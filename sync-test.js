// sync-test.js —— A 批 · 记录级同步验收（真 Edge headless，假云端，两台设备交替改）
//
// 用法：node sync-test.js
// 退出码：0 全过 / 1 有失败 / 2 环境缺件（找不到 Edge）
//
// 为什么用假云端而不是真 GitHub：要验的是**合并规则**（墓碑、时间戳、并集），
// 那部分跟网络无关；真仓库只验证「写进去的格式对不对」，一次人工验收就够。
// 假云端必须是「按文件存取 + sha」的形状，能挡住「整包覆盖」这类错误实现。

const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = __dirname;
const TMP = path.join(ROOT, '.scratch', 'sync');
const EDGE = process.env.EDGE || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const PORT = Number(process.env.PORT || 8802);
const CDP_PORT = Number(process.env.CDP_PORT || 9341);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail });
  console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (ok ? '' : '    ← ' + JSON.stringify(detail)));
}

const MIME = { '.js': 'text/javascript; charset=utf-8', '.html': 'text/html; charset=utf-8', '.json': 'application/json' };
function serve() {
  const srv = http.createServer((req, res) => {
    const u = decodeURIComponent(req.url.split('?')[0]);
    if (u === '/__synctest.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end('<!doctype html><meta charset="utf-8"><title>sync-test</title><script src="/sync.js"></script>');
    }
    const file = path.join(ROOT, u.replace(/^\/+/, ''));
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404);
      return res.end('404');
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => srv.listen(PORT, '127.0.0.1', () => resolve(srv)));
}

class CDP {
  constructor(ws) { this.ws = ws; this.id = 0; this.pend = new Map(); }
  static async launch(profile, port) {
    const proc = spawn(EDGE, ['--headless=new', '--remote-debugging-port=' + port, '--user-data-dir=' + profile,
      '--no-first-run', '--no-default-browser-check', '--disable-gpu', 'about:blank'], { stdio: 'ignore' });
    let ver = null;
    for (let i = 0; i < 80 && !ver; i++) {
      try { ver = await (await fetch('http://127.0.0.1:' + port + '/json/version')).json(); }
      catch { await sleep(250); }
    }
    if (!ver) { proc.kill(); throw new Error('ENV'); }
    const ws = new WebSocket(ver.webSocketDebuggerUrl);
    await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
    const c = new CDP(ws);
    c.proc = proc;
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      const p = m.id && c.pend.get(m.id);
      if (!p) return;
      c.pend.delete(m.id);
      m.error ? p.no(new Error(m.error.message)) : p.ok(m.result);
    };
    return c;
  }
  send(method, params = {}, sid) {
    const id = ++this.id;
    this.ws.send(JSON.stringify(sid ? { id, method, params, sessionId: sid } : { id, method, params }));
    return new Promise((ok, no) => this.pend.set(id, { ok, no }));
  }
  async page(url) {
    const { targetId } = await this.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
    this.sid = sessionId;
    await this.send('Page.enable', {}, sessionId);
    await this.send('Runtime.enable', {}, sessionId);
    await this.send('Page.navigate', { url }, sessionId);
    await sleep(1200);
  }
  async eval(body) {
    const r = await this.send('Runtime.evaluate', {
      expression: '(async () => { ' + body + ' })()', awaitPromise: true, returnByValue: true,
    }, this.sid);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }
  close() { try { this.proc.kill(); } catch { /* 已退出 */ } }
}

async function evalT(cdp, body, ms) {
  let timer = null;
  const guard = new Promise((_, no) => { timer = setTimeout(() => no(new Error('超时')), ms || 60000); });
  try { return await Promise.race([cdp.eval(body), guard]); } finally { clearTimeout(timer); }
}

// 页面里用的假云端 + 两台设备（作为一段前置脚本注入）
const FIXTURE = `
  const cloud = new Map();
  let seq = 0;
  const mkTransport = () => ({
    async get(p) { const v = cloud.get(p); return v ? { content: v.content, sha: v.sha } : null; },
    async list(dir) {
      const out = [];
      for (const k of cloud.keys()) if (k.startsWith(dir + '/')) out.push({ name: k.slice(dir.length + 1), sha: cloud.get(k).sha });
      return out;
    },
    async put(p, text, sha) { seq++; const s = 'sha' + seq; cloud.set(p, { content: ZSync.b64encode(text), sha: s }); return { content: { sha: s } }; },
  });
  const book = (docId, key, name, updatedAt) => ({ docId, key, name, kind: 'epub', fingerprint: { fileHash: 'h-' + docId, convVersion: 'conv-1', promptVersion: 'clean-1' }, updatedAt: updatedAt || 0, deletedAt: null });
  const arc = { id: 'arc-1', level: 2, verdict: 'ok', playable: true, coverage: { chars: 1234, paras: 12 }, fingerprint: { fileHash: 'h', convVersion: 'conv-1', promptVersion: 'clean-1' } };
  const pos = (at, ch, dev) => ({ at, ch, ratio: 0.5, device: dev });
`;

(async () => {
  if (!fs.existsSync(EDGE)) {
    console.log('SKIP  找不到 Edge：' + EDGE);
    process.exit(2);
  }
  fs.mkdirSync(TMP, { recursive: true });
  // 每次跑用**全新**的 profile 目录，不去递归删旧的：旧 profile 有几百个文件，
  // 删除会撞上环境的批量删除阈值（safe-delete），整份测试在启动阶段就崩（与 smoke.js 同一处理）。
  const prof = path.join(TMP, 'prof-' + process.pid + '-' + Date.now());
  const srv = await serve();
  const base = 'http://127.0.0.1:' + PORT;
  let cdp = null;
  try {
    cdp = await CDP.launch(prof, CDP_PORT);
    await cdp.page(base + '/__synctest.html');

    const ready = await cdp.eval('return { has: typeof ZSync === "object", schema: ZSync && ZSync.SCHEMA };');
    check('ZSync 已加载（schema 4：墓碑字段入 learner）', ready.has && ready.schema === 4, ready);

    // ── 1. 路径：一人一仓 / 老布局兜底 ──
    const paths = await cdp.eval('return { withPerson: ZSync.pathOf("alice", "dev-a1"), noPerson: ZSync.pathOf("", "dev-a1"), dirty: ZSync.pathOf("a/b c", "d 1") };');
    check('云端路径是 <人>/<设备>.json，没填人退回 devices/<设备>.json',
      paths.withPerson === 'alice/dev-a1.json' && paths.noPerson === 'devices/dev-a1.json'
      && paths.dirty === 'a_b_c/d_1.json', paths);

    // ── 2. 两台设备各改一本 → 两边都在（不是整包覆盖）──
    const twoBooks = await evalT(cdp, FIXTURE + `
      const t = mkTransport();
      // A 设备：有书 X 和 Y，位置在 X 第 3 章
      const aRec = {
        'doc-x': ZSync.recordOf({ doc: book('doc-x', 'key-x', '书 X'), archive: arc, position: pos(100, 3, 'dev-a'), device: 'dev-a' }),
        'doc-y': ZSync.recordOf({ doc: book('doc-y', 'key-y', '书 Y'), archive: arc, position: pos(100, 1, 'dev-a'), device: 'dev-a' }),
      };
      const ra = await ZSync.syncNow({ transport: t, person: 'alice', device: 'dev-a', records: aRec, now: 100 });
      // B 设备：只有书 X，位置更早（第 1 章）；同步后应当拿到 A 的第 3 章
      const bRec = {
        'doc-x': ZSync.recordOf({ doc: book('doc-x', 'key-x', '书 X'), archive: arc, position: pos(50, 1, 'dev-b'), device: 'dev-b' }),
      };
      const rb = await ZSync.syncNow({ transport: t, person: 'alice', device: 'dev-b', records: bRec, now: 200 });
      // B 又往前读到第 5 章，推上去；A 再拉
      const bRec2 = JSON.parse(JSON.stringify(rb.state.records));
      bRec2['doc-x'].position = { at: 300, ch: 5, ratio: 0.5, device: 'dev-b' };
      bRec2['doc-x'].updatedAt = 300;
      bRec2['doc-x'].history = bRec2['doc-x'].history.concat([{ at: 300, ch: 5, ratio: 0.5, device: 'dev-b' }]);
      const rb2 = await ZSync.syncNow({ transport: t, person: 'alice', device: 'dev-b', records: bRec2, now: 300 });
      const aRec2 = JSON.parse(JSON.stringify(ra.state.records));
      const ra2 = await ZSync.syncNow({ transport: t, person: 'alice', device: 'dev-a', records: aRec2, now: 400 });
      const files = Array.from(cloud.keys()).sort();
      return {
        files,
        bSeesX: !!rb.state.records['doc-x'],
        bSeesY: !!rb.state.records['doc-y'],
        bCh: rb.state.records['doc-x'].position.ch,
        aChAfter: ra2.state.records['doc-x'].position.ch,
        aHistory: (ra2.state.records['doc-x'].history || []).map((h) => h.ch + '@' + h.device),
        aStillHasY: !!ra2.state.records['doc-y'],
        uploaded: ra2.uploaded > 0,
      };
    `);
    check('两台设备各改一本：同步后两边都看得见（记录级，不整包覆盖）',
      twoBooks.bSeesX && twoBooks.bSeesY && twoBooks.aStillHasY, twoBooks);
    check('B 拉到 A 的位置后继续读到第 5 章，A 再拉能拿到第 5 章',
      twoBooks.bCh === 3 && twoBooks.aChAfter === 5, twoBooks);
    check('两台各自的进度都留在 history 里（不是二选一丢掉）',
      twoBooks.aHistory.includes('3@dev-a') && twoBooks.aHistory.includes('5@dev-b'), twoBooks.aHistory);
    check('每个设备只写自己的文件', twoBooks.files.join(',') === 'alice/dev-a.json,alice/dev-b.json', twoBooks.files);

    // ── 3. 删书不复活：B 删了，A 手里还有更新的位置，推上去也不能把书带回来 ──
    const tomb = await evalT(cdp, FIXTURE + `
      const t = mkTransport();
      // A 有书 Z（位置 t=100）
      const aRec = { 'doc-z': ZSync.recordOf({ doc: book('doc-z', 'key-z', '书 Z'), archive: arc, position: pos(100, 2, 'dev-a'), device: 'dev-a' }) };
      const ra = await ZSync.syncNow({ transport: t, person: 'alice', device: 'dev-a', records: aRec, now: 100 });
      // B 拉到书 Z，然后删掉它（墓碑 t=500）
      let bRec = JSON.parse(JSON.stringify(ra.state.records));
      bRec['doc-z'].deleted = true;
      bRec['doc-z'].deletedAt = 500;
      bRec['doc-z'].updatedAt = 500;
      const rb = await ZSync.syncNow({ transport: t, person: 'alice', device: 'dev-b', records: bRec, now: 500 });
      // A 又从自己那份旧记录推了一次（它还活着，位置更新到 t=600）
      let aRec2 = JSON.parse(JSON.stringify(ra.state.records));
      aRec2['doc-z'].position = { at: 600, ch: 4, ratio: 0.5, device: 'dev-a' };
      aRec2['doc-z'].updatedAt = 600;
      const ra2 = await ZSync.syncNow({ transport: t, person: 'alice', device: 'dev-a', records: aRec2, now: 600 });
      // B 再拉一次
      const rb2 = await ZSync.syncNow({ transport: t, person: 'alice', device: 'dev-b', records: rb.state.records, now: 700 });
      return {
        aAfterDelete: !!ra2.state.records['doc-z'].deleted,
        bStillDeleted: !!rb2.state.records['doc-z'].deleted,
        bTombAt: rb2.state.records['doc-z'].deletedAt,
      };
    `);
    check('删书不复活：A 手上还有更新的位置，推上去也不会把书带回来',
      tomb.aAfterDelete === true && tomb.bStillDeleted === true && tomb.bTombAt === 500, tomb);

    // ── 4. 显式复活：revivedAt 晚于 deletedAt 才认 ──
    const revive = await cdp.eval(FIXTURE + `
      const rec = { docId: 'doc-z', deleted: true, deletedAt: 500, updatedAt: 500, history: [] };
      const live = { docId: 'doc-z', deleted: false, deletedAt: null, updatedAt: 600, revivedAt: 900, position: { at: 900, ch: 4 }, history: [] };
      const older = { docId: 'doc-z', deleted: false, deletedAt: null, updatedAt: 700, position: { at: 700, ch: 3 }, history: [] };
      return {
        revived: ZSync.mergeRecord(rec, live).deleted === false,
        notRevivedByOlder: ZSync.mergeRecord(rec, older).deleted === true,
        keptTomb: ZSync.mergeRecord(rec, { docId: 'doc-z', deleted: true, deletedAt: 400, updatedAt: 400, history: [] }).deletedAt === 500,
      };
    `);
    check('只有显式复活（revivedAt > deletedAt）才算活过来，更新的「活」记录不能顶开墓碑',
      revive.revived && revive.notRevivedByOlder && revive.keptTomb, revive);

    // ── 5. 坏远端文件不能把整次同步带崩 ──
    const bad = await evalT(cdp, FIXTURE + `
      const t = mkTransport();
      cloud.set('alice/dev-bad.json', { content: ZSync.b64encode('{ 这不是 JSON'), sha: 's-bad' });
      const rec = { 'doc-q': ZSync.recordOf({ doc: book('doc-q', 'key-q', '书 Q'), archive: arc, position: pos(10, 1, 'dev-a'), device: 'dev-a' }) };
      const r = await ZSync.syncNow({ transport: t, person: 'alice', device: 'dev-a', records: rec, now: 10 });
      return { ok: !!r.state.records['doc-q'], path: r.path };
    `);
    check('远端有坏 JSON 时跳过它，自己的同步照常完成', bad.ok === true && bad.path === 'alice/dev-a.json', bad);

    // ── 6. 真传输层带 ETag：第二次读到 304 不重下正文 ──
    const etag = await cdp.eval(`
      const calls = [];
      const TAG = 'W/"abc123"';
      const fakeFetch = async (url, opts) => {
        calls.push({ inm: (opts.headers && opts.headers['If-None-Match']) || '' });
        if (opts.headers && opts.headers['If-None-Match'] === TAG) {
          return { status: 304, ok: false, headers: { get: () => TAG }, json: async () => ({}) };
        }
        return {
          status: 200, ok: true,
          headers: { get: (k) => String(k).toLowerCase() === 'etag' ? TAG : null },
          json: async () => ({ content: ZSync.b64encode(JSON.stringify({ hello: 1 })), sha: 'sha-1', name: 'a.json' }),
        };
      };
      const t = ZSync.githubDriver({ token: 'x', repo: 'owner/repo', fetchImpl: fakeFetch });
      const one = await t.get('alice/dev-a.json');
      const two = await t.get('alice/dev-a.json');
      return { calls: calls.map((c) => c.inm), firstSha: one.sha, secondCached: !!two.cached, secondSha: two.sha };
    `);
    check('读取带 ETag：第一次 200、第二次发 If-None-Match 拿 304 用缓存（不吃 CDN 旧版）',
      etag.calls.length === 2 && etag.calls[1] === 'W/"abc123"' && etag.secondCached === true
      && etag.firstSha === 'sha-1' && etag.secondSha === 'sha-1', etag);

    // ── 6b.（2026-12-02 §6）>1MB 的正文：Contents 回 encoding:none + content:''，
    //        必须照 sha 去 Blobs 接口取回。旧代码原样返回空串 → 上层 JSON.parse 抛
    //        `Unexpected end of JSON input`（真机 1.1MB 那本）。
    const bigBlob = await cdp.eval(`
      const BODY = JSON.stringify({ name: '大书', chapters: [{ title: '第1章', text: 'x'.repeat(40) }] });
      const mk = (kind) => {
        const calls = [];
        const fakeFetch = async (url, opts) => {
          calls.push({ url, inm: (opts.headers && opts.headers['If-None-Match']) || '' });
          if (url.indexOf('/git/blobs/') >= 0) {
            // 只有大小写对得上 sha 的请求才回正文，顺手验「URL 拼对了」
            if (url.indexOf('/git/blobs/sha-big') < 0) return { status: 404, ok: false, headers: { get: () => null }, json: async () => ({}) };
            return { status: 200, ok: true, headers: { get: () => null },
                     json: async () => ({ content: ZSync.b64encode(BODY), encoding: 'base64', size: BODY.length }) };
          }
          if (kind === 'inline') {
            // 小文件：Contents 直接把正文内联回来
            return { status: 200, ok: true, headers: { get: () => 'W/"small"' },
                     json: async () => ({ content: ZSync.b64encode(BODY), encoding: 'base64', sha: 'sha-big' }) };
          }
          // 第二次带 If-None-Match 过来 → 304，走缓存（真实 GitHub 的行为）
          if (opts.headers && opts.headers['If-None-Match'] === 'W/"big"') {
            return { status: 304, ok: false, headers: { get: () => null }, json: async () => ({}) };
          }
          // >1MB：正文不内联，只给 sha
          return { status: 200, ok: true, headers: { get: () => 'W/"big"' },
                   json: async () => ({ content: '', encoding: 'none', sha: 'sha-big', size: 1103283 }) };
        };
        return { calls, t: ZSync.githubDriver({ token: 'x', repo: 'o/r', fetchImpl: fakeFetch }) };
      };
      const blobOf = (calls) => calls.filter((c) => c.url.indexOf('/git/blobs/') >= 0).length;
      const contentsOf = (calls) => calls.filter((c) => c.url.indexOf('/contents/') >= 0).length;
      const decoded = (f) => { try { return JSON.parse(ZSync.b64decode(f.content)).name; } catch (e) { return 'ERR:' + e.message; } };

      // ① Contents 回 encoding:none → 必须发 blob 请求并解出正文
      const big = mk('none');
      const one = await big.t.get('p-alice/texts/mbig.json');
      const r1 = { enc: one.encoding, sha: one.sha, decoded: decoded(one), blob: blobOf(big.calls), contents: contentsOf(big.calls) };

      // ② 同一条再读一次（304 走缓存）：正文还得在，且靠 memo 不多打一次 blob
      const two = await big.t.get('p-alice/texts/mbig.json');
      const r2 = { cached: !!two.cached, decoded: decoded(two), blob: blobOf(big.calls), inm: big.calls[big.calls.length - 1].inm };

      // ③ 小文件（Contents 内联）→ 一次 blob 都不该发
      const small = mk('inline');
      const three = await small.t.get('p-alice/texts/msmall.json');
      const r3 = { decoded: decoded(three), blob: blobOf(small.calls), contents: contentsOf(small.calls) };

      // ④ 路径无关：记录文件（device json）>1MB 也走同一条，不另开分支
      const dev = mk('none');
      const four = await dev.t.get('p-alice/dev-a.json');
      const r4 = { decoded: decoded(four), blob: blobOf(dev.calls) };

      // ⑤ blob 取不到时给人话（带 HTTP 码），不是空串往下传
      const bad = ZSync.githubDriver({ token: 'x', repo: 'o/r', fetchImpl: async (url) => {
        if (url.indexOf('/git/blobs/') >= 0) return { status: 502, ok: false, headers: { get: () => null }, json: async () => ({}) };
        return { status: 200, ok: true, headers: { get: () => null },
                 json: async () => ({ content: '', encoding: 'none', sha: 'sha-x' }) };
      } });
      let badMsg = '';
      try { await bad.get('p-alice/texts/mbad.json'); } catch (e) { badMsg = String(e.message || e); }

      // ⑥ P2：metaOnly = 只为拿 sha（上传幂等），200/304 都不许补 blob
      const meta = mk('none');
      const five = await meta.t.get('p-alice/dev-meta.json', { metaOnly: true });
      const r5 = { enc: five.encoding, sha: five.sha, blob: blobOf(meta.calls),
                   contents: contentsOf(meta.calls) };
      const six = await meta.t.get('p-alice/dev-meta.json', { metaOnly: true });
      const r6 = { cached: !!six.cached, blob: blobOf(meta.calls),
                   inm: meta.calls[meta.calls.length - 1].inm };
      // ⑦ 回归保护：不传 metaOnly 的默认读取仍补正文
      const dflt = mk('none');
      await dflt.t.get('p-alice/dev-dflt.json');
      const seven = await dflt.t.get('p-alice/dev-dflt.json');
      const r7 = { blob: blobOf(dflt.calls), decoded: decoded(seven) };

      return { r1, r2, r3, r4, r5, r6, r7, badMsg };
    `);
    check('>1MB 正文：Contents 回 encoding:none + sha → 走 Blobs 取回并解出（旧码只剩空串，必挂）',
      bigBlob.r1.enc === 'base64' && bigBlob.r1.decoded === '大书'
      && bigBlob.r1.blob === 1 && bigBlob.r1.contents === 1, bigBlob.r1);
    check('304 复用缓存时正文不丢，且不重复打 Blobs 接口（memo）',
      bigBlob.r2.cached === true && bigBlob.r2.decoded === '大书' && bigBlob.r2.blob === 1
      && bigBlob.r2.inm === 'W/"big"', bigBlob.r2);
    check('Contents 已内联正文（小文件）→ 一次 Blobs 都不发（少一次调用）',
      bigBlob.r3.decoded === '大书' && bigBlob.r3.blob === 0 && bigBlob.r3.contents === 1, bigBlob.r3);
    check('路径无关：device json 也走同一条回退，不为记录文件另开分支',
      bigBlob.r4.decoded === '大书' && bigBlob.r4.blob === 1, bigBlob.r4);
    check('Blobs 取不到时抛人话（带 HTTP 码），不把空串往下传',
      /取回正文失败/.test(bigBlob.badMsg || '') && /502/.test(bigBlob.badMsg || ''), bigBlob.badMsg);
    check('P2 >1MB metaOnly（200）：只要 sha、不打 Blobs（fetch 计数 0）（旧码必挂）',
      bigBlob.r5.sha === 'sha-big' && bigBlob.r5.enc === 'none'
      && bigBlob.r5.blob === 0 && bigBlob.r5.contents === 1, bigBlob.r5);
    check('P2 metaOnly（304）：复用缓存也不补正文、不多打 Blobs',
      bigBlob.r6.cached === true && bigBlob.r6.blob === 0
      && bigBlob.r6.inm === 'W/"big"', bigBlob.r6);
    check('P2 默认 get 仍补正文（只有显式 metaOnly 才跳过）',
      bigBlob.r7.blob === 1 && bigBlob.r7.decoded === '大书', bigBlob.r7);

    // ── 7. 上传内容只含自己的记录 + 别人文件还在 ──
    const own = await evalT(cdp, FIXTURE + `
      const t = mkTransport();
      const aRec = { 'doc-1': ZSync.recordOf({ doc: book('doc-1', 'k1', '书 1'), archive: arc, position: pos(10, 1, 'dev-a'), device: 'dev-a' }) };
      await ZSync.syncNow({ transport: t, person: 'alice', device: 'dev-a', records: aRec, now: 10 });
      const bRec = { 'doc-2': ZSync.recordOf({ doc: book('doc-2', 'k2', '书 2'), archive: arc, position: pos(20, 2, 'dev-b'), device: 'dev-b' }) };
      const rb = await ZSync.syncNow({ transport: t, person: 'alice', device: 'dev-b', records: bRec, now: 20 });
      const aBody = JSON.parse(ZSync.b64decode(cloud.get('alice/dev-a.json').content));
      const bBody = JSON.parse(ZSync.b64decode(cloud.get('alice/dev-b.json').content));
      return {
        aFileHasOnlyOwnOrMerged: !!aBody.records['doc-1'],
        aFileAlsoGotB: !!aBody.records['doc-2'],
        bFileGotBoth: !!bBody.records['doc-1'] && !!bBody.records['doc-2'],
        files: Array.from(cloud.keys()).sort().length,
      };
    `);
    check('自己文件里带上合并结果、别人文件不被改写（各自只写自己那份）',
      own.aFileHasOnlyOwnOrMerged && own.bFileGotBoth && own.files === 2, own);

    // ── 8.（2026-11-30 家庭账户）syncNow 只列当前人目录，旧 devices/ 不再读 ──
    // 旧代码列 devices/ 必挂。
    const personOnly = await evalT(cdp, FIXTURE + `
      const t = mkTransport();
      // 旧布局里留一个别的设备的整包文件（升级前的数据）
      cloud.set('devices/dev-old.json', { content: ZSync.b64encode(JSON.stringify({
        schema: 2, person: '', device: 'dev-old', updatedAt: 10,
        records: { 'doc-old': ZSync.recordOf({ doc: book('doc-old', 'k-old', '旧书'), archive: arc, position: pos(10, 1, 'dev-old'), device: 'dev-old' }) },
      })), sha: 's-old' });
      const rec = { 'doc-new': ZSync.recordOf({ doc: book('doc-new', 'k-new', '新书'), archive: arc, position: pos(20, 1, 'dev-a'), device: 'dev-a' }) };
      const r = await ZSync.syncNow({ driver: t, person: 'p-alice', device: 'dev-a', records: rec, now: 20 });
      return {
        files: Array.from(cloud.keys()).sort(),
        gotOld: !!r.state.records['doc-old'],       // 必须是 false：旧目录不回读（回填是整包层一次性的事）
        hasNew: !!r.state.records['doc-new'],
        path: r.path,
        listed: r.devices,
      };
    `);
    check('记录层只列当前人目录：devices/ 里的旧文件不再被合并进来',
      personOnly.gotOld === false && personOnly.hasNew === true
      && personOnly.path === 'p-alice/dev-a.json'
      && !personOnly.listed.includes('dev-old.json'), personOnly);
    check('整包目录按人分开：自己文件写在 <id>/<设备>.json，旧 devices/ 文件原样保留',
      personOnly.files.join(',') === 'devices/dev-old.json,p-alice/dev-a.json', personOnly.files);

    // ── 9.（2026-11-30）driver 抽象：oneDriveDriver 抛错且不回落 GitHub ──
    // 旧代码没有 driver，必挂。
    const driver = await cdp.eval(`
      const out = { hasGithub: typeof ZSync.githubDriver === 'function', threw: false, msg: '' };
      try { ZSync.oneDriveDriver(); } catch (e) { out.threw = true; out.msg = String(e.message || e); }
      const g = ZSync.githubDriver({ token: 'x', repo: 'o/r', fetchImpl: async () => ({ status: 404, ok: false, headers: { get: () => null }, json: async () => ({}) }) });
      out.driverShape = typeof g.get === 'function' && typeof g.put === 'function' && typeof g.list === 'function';
      return out;
    `);
    check('oneDriveDriver() 调用即抛「未实现」，githubDriver 保留 {get,put(,list)} 形状',
      driver.hasGithub && driver.threw && /未实现/.test(driver.msg) && driver.driverShape, driver);

    // ── 10.（2026-11-30）srs 入记录级同步：updatedAt 新者胜 + 墓碑同删 ──
    // 旧代码不同步 srs，必挂。
    const srs = await evalT(cdp, FIXTURE + `
      const t = mkTransport();
      // 建议 5（2026-11-30 审）：载荷必须整条走 —— state / learning_steps / last_review
      // 缺一个，本地没有该行的设备就会拿半条 srs（退回 New、丢学习步）。
      const srsRow = (reps, updatedAt) => ({ cardId: 'card-x', due: updatedAt, stability: 3, difficulty: 5,
        elapsed_days: 0, scheduled_days: 1, reps, lapses: 0,
        state: 2, learning_steps: 1, last_review: updatedAt - 1, updatedAt });
      // A：card-x reps=1（旧）；B：card-x reps=2（新）；B 还删了 card-dead（墓碑）
      const aRec = { 'doc-1': ZSync.recordOf({ doc: book('doc-1', 'k1', '书 1'), archive: arc, position: pos(10, 1, 'dev-a'), device: 'dev-a' }) };
      await ZSync.syncNow({ driver: t, person: 'p-alice', device: 'dev-a', records: aRec,
        srs: { 'card-x': srsRow(1, 100), 'card-dead': srsRow(5, 100) }, deletedCards: [], now: 100 });
      const bRec = { 'doc-1': ZSync.recordOf({ doc: book('doc-1', 'k1', '书 1'), archive: arc, position: pos(20, 2, 'dev-b'), device: 'dev-b' }) };
      const rb = await ZSync.syncNow({ driver: t, person: 'p-alice', device: 'dev-b', records: bRec,
        srs: { 'card-x': srsRow(2, 200) }, deletedCards: ['card-dead'], now: 200 });
      // A 再拉：card-x 应该变成 B 的新值，card-dead 应该被墓碑删掉
      const aRec2 = JSON.parse(JSON.stringify(rb.state.records));
      const ra2 = await ZSync.syncNow({ driver: t, person: 'p-alice', device: 'dev-a', records: aRec2,
        srs: { 'card-x': srsRow(1, 100), 'card-dead': srsRow(5, 100) }, deletedCards: [], now: 300 });
      return {
        bTookNew: rb.state.srs['card-x'] && rb.state.srs['card-x'].reps === 2,
        bDeletedDead: !rb.state.srs['card-dead'],
        aTookNew: ra2.state.srs['card-x'] && ra2.state.srs['card-x'].reps === 2,
        aDeletedDead: !ra2.state.srs['card-dead'],
        deletedCardsUnion: (ra2.state.deletedCards || []).includes('card-dead'),
        bFullRow: !!(rb.state.srs['card-x'] && rb.state.srs['card-x'].state === 2
          && rb.state.srs['card-x'].learning_steps === 1
          && rb.state.srs['card-x'].last_review === 199),
        aRowInState: !!(ra2.state.srs['card-x'] && ra2.state.srs['card-x'].state === 2
          && ra2.state.srs['card-x'].learning_steps === 1),
      };
    `);
    check('srs 按 updatedAt 新者胜合并（A 旧 reps=1 不顶掉 B 新 reps=2）',
      srs.bTookNew && srs.aTookNew, srs);
    check('墓碑删掉的卡连 srs 一起删，deletedCards 并集传下去',
      srs.bDeletedDead && srs.aDeletedDead && srs.deletedCardsUnion, srs);
    check('srs 整条走：state / learning_steps / last_review 合并后不丢（不是半条）',
      srs.bFullRow && srs.aRowInState, srs);

    // ── 11.（2026-11-30）两个人目录互不可见 ──
    const sep = await evalT(cdp, FIXTURE + `
      const t = mkTransport();
      const rec = { 'doc-1': ZSync.recordOf({ doc: book('doc-1', 'k1', '书 1'), archive: arc, position: pos(10, 1, 'dev-a'), device: 'dev-a' }) };
      await ZSync.syncNow({ driver: t, person: 'p-alice', device: 'dev-a', records: rec, now: 10 });
      // 换个人同步：不该看到 alice 的任何记录
      const r2 = await ZSync.syncNow({ driver: t, person: 'p-bob', device: 'dev-a', records: {}, now: 20 });
      return { bobSeesAlice: Object.keys(r2.state.records).length > 0, bobPath: r2.path };
    `);
    check('不同使用者的云端目录互不可见（p-bob 看不到 p-alice 的书）',
      sep.bobSeesAlice === false && sep.bobPath === 'p-bob/dev-a.json', sep);

    // ── 12.（2026-11-30 云端书库）cloud 清单随记录往返 ──
    const cloudRec = await evalT(cdp, FIXTURE + `
      const t = mkTransport();
      const matDoc = { docId: 'm1a2b3c4', key: '我的书.pdf|4096', name: '我的书.pdf', kind: 'pdf', updatedAt: 500 };
      const cl = { provider: 'baidu', docId: 'm1a2b3c4', name: 'm1a2b3c4.pdf', origName: '我的书.pdf',
        size: 4096, md5: 'abc123', uploadedAt: 900, path: '/apps/Aegis/zenus/p-alice/books/m1a2b3c4.pdf' };
      const recA = { 'm1a2b3c4': ZSync.recordOf({ doc: matDoc, archive: null, position: pos(30, 3, 'dev-a'), device: 'dev-a', cloud: cl }) };
      const ra = await ZSync.syncNow({ driver: t, person: 'p-alice', device: 'dev-a', records: recA, now: 1000 });
      // 另一台设备：本机什么都没有（新装），只该拿到云端清单
      const rb = await ZSync.syncNow({ driver: t, person: 'p-alice', device: 'dev-b', records: {}, now: 1100 });
      const got = rb.state.records['m1a2b3c4'] || {};
      // A 端把清单「降级」（uploadedAt 更旧、md5 不同）再推：不该顶掉已上传的那份
      const stale = { 'm1a2b3c4': ZSync.recordOf({ doc: matDoc, archive: null, position: null, device: 'dev-a',
        cloud: { ...cl, uploadedAt: 100, md5: 'old', size: 1 } }) };
      const ra2 = await ZSync.syncNow({ driver: t, person: 'p-alice', device: 'dev-a', records: stale, now: 1200 });
      const kept = (ra2.state.records['m1a2b3c4'] || {}).cloud || {};
      return {
        bHasCloud: !!(got.cloud && got.cloud.path && got.cloud.origName === '我的书.pdf'
          && got.cloud.size === 4096 && got.cloud.md5 === 'abc123'),
        bKey: got.key, bPos: got.position && got.position.ch,
        keptMd5: kept.md5, keptSize: kept.size,
        aUploaded: Object.keys(ra.state.records).length,
      };
    `);
    check('cloud 清单随记录往返：B 设备读到原名/大小/md5/路径（能照着还原）',
      cloudRec.bHasCloud === true && cloudRec.bKey === '我的书.pdf|4096'
      && cloudRec.bPos === 3 && cloudRec.aUploaded === 1, cloudRec);
    check('cloud 清单按 uploadedAt 比：旧的清单推上来不顶掉已上传的那份',
      cloudRec.keptMd5 === 'abc123' && cloudRec.keptSize === 4096, cloudRec);



    // ── 13.（2026-12-01 v3）卡片/生词/进度随同一份设备文件走 ──
    // 旧实现是两个写者写同一个文件：整包层写 progress/known/userCards，记录层紧接着覆盖 —— 必挂。
    const learner1 = await evalT(cdp, FIXTURE + `
      const t = mkTransport();
      const card = (id, front, updatedAt) => ({ id, front, updatedAt, source: { kind: 'word' } });
      const ov = (id, front, updatedAt) => ({ id, __override: true, front, updatedAt });
      const la = {
        progress: { c1: { reps: 2, due: 500 } },
        log: [{ id: 'c1', r: 'good', ts: 100 }],
        known: { alpha: { ts: 100, why: 'manual' }, beta: { at: 200, why: 'manual' } },
        userCards: [card('c1', 'run out of', 100)],
        overrides: [ov('pack-1', '改过的 pack 卡', 100)],
        deleted: [],
      };
      await ZSync.syncNow({ driver: t, person: 'p-x', device: 'dev-a', records: {}, learner: la, now: 100 });
      const rb = await ZSync.syncNow({ driver: t, person: 'p-x', device: 'dev-b', records: {}, learner: {}, now: 200 });
      const L = rb.state.learner || {};
      const body = JSON.parse(ZSync.b64decode(cloud.get('p-x/dev-b.json').content));
      return {
        cards: (L.userCards || []).map((c) => c.id),
        ov: (L.overrides || []).map((c) => c.id),
        known: Object.keys(L.known || {}).sort().join(','),
        prog: L.progress && L.progress.c1 && L.progress.c1.reps,
        log: (L.log || []).length,
        hasRecords: !!body.records, hasLearner: !!body.learner,
        topLevelProgress: Object.prototype.hasOwnProperty.call(body, 'progress'),
        schema: body.schema,
      };
    `);
    check('卡片/生词/进度到另一台设备：卡片 1 张、覆盖 1 条、生词 2 个、进度 reps=2',
      learner1.cards.join(',') === 'c1' && learner1.ov.join(',') === 'pack-1'
      && learner1.known === 'alpha,beta' && learner1.prog === 2 && learner1.log === 1, learner1);
    check('单一写者：同一个文件里同时有 records 和 learner，没有顶层 progress（schema 4）',
      learner1.hasRecords && learner1.hasLearner && learner1.topLevelProgress === false
      && learner1.schema === 4, learner1);

    // ── 14. 合并规则：卡片新者胜、生词再新者胜、墓碑单调 ──
    const learner2 = await evalT(cdp, FIXTURE + `
      const t = mkTransport();
      const la = { known: { alpha: { ts: 100 } }, userCards: [{ id: 'c1', front: '旧 front', updatedAt: 100 }], deleted: [] };
      await ZSync.syncNow({ driver: t, person: 'p-y', device: 'dev-a', records: {}, learner: la, now: 100 });
      const lb = { known: { alpha: { ts: 50 } }, userCards: [
          { id: 'c1', front: '新 front', updatedAt: 300 },
          { id: 'c2', front: '要删的卡', updatedAt: 300 },
        ], deleted: ['c2'] };
      const rb = await ZSync.syncNow({ driver: t, person: 'p-y', device: 'dev-b', records: {}, learner: lb, now: 300 });
      // A 再拉：不该把 c1 的旧 front 顶回来，也不该让 c2 复活
      const ra2 = await ZSync.syncNow({ driver: t, person: 'p-y', device: 'dev-a', records: {}, learner: la, now: 400 });
      const L2 = ra2.state.learner || {};
      const c1 = (L2.userCards || []).find((c) => c.id === 'c1') || {};
      return {
        front: c1.front,
        noC2: !(L2.userCards || []).some((c) => c.id === 'c2'),
        knownTs: L2.known && L2.known.alpha && L2.known.alpha.ts,
        deleted: (L2.deleted || []).join(','),
      };
    `);
    check('卡片按 updatedAt 新者胜（旧 front 不顶掉新的），删掉的卡不复活',
      learner2.front === '新 front' && learner2.noC2 === true && learner2.deleted === 'c2', learner2);
    check('生词按时间戳新者胜（先推的 ts=100 不被后来的 ts=50 覆盖）',
      learner2.knownTs === 100, learner2);

    // ── 15. 升级兼容：v2 文件的顶层 progress/known/userCards 要折叠进 learner ──
    // 不折叠 = 升级后第一次同步把老设备的生词/卡片全丢掉。
    const legacy = await evalT(cdp, FIXTURE + `
      const t = mkTransport();
      cloud.set('p-z/dev-old.json', { content: ZSync.b64encode(JSON.stringify({
        schema: 2, person: 'p-z', device: 'dev-old', updatedAt: 10, records: {},
        progress: { legacy: { reps: 1, due: 1 } },
        known: { oldword: { ts: 5 } },
        userCards: [{ id: 'oldc', front: '老卡', updatedAt: 5 }],
      })), sha: 's-old' });
      const r = await ZSync.syncNow({ driver: t, person: 'p-z', device: 'dev-new', records: {}, learner: {}, now: 20 });
      const L = r.state.learner || {};
      return {
        known: Object.keys(L.known || {}).join(','),
        prog: !!(L.progress && L.progress.legacy),
        card: (L.userCards || []).map((c) => c.id).join(','),
      };
    `);
    check('v2 老文件的顶层 progress/known/userCards 折进 learner（升级不丢数据）',
      legacy.known === 'oldword' && legacy.prog === true && legacy.card === 'oldc', legacy);

    // ── 16.（§2.1）生词删除跨设备：A 标记 → B 可见 → A 取消 → B 消失 → A 再标记 → B 又可见 ──
    // 旧代码必挂：known 只按 ts 取新者胜，A 删掉本机 known 后，B 的旧 known 会被并回去复活。
    const knownTomb = await evalT(cdp, FIXTURE + `
      const t = mkTransport();
      const mkL = (kn, kd) => ({ progress:{}, log:[], known:kn, userCards:[], overrides:[], deleted:[],
                                knownDeleted: kd || {}, matDeleted:{} });
      await ZSync.syncNow({ driver:t, person:'p-kd', device:'dev-a', records:{},
                            learner:mkL({ alpha:{ at:100, why:'manual' } }), now:100 });
      const rb1 = await ZSync.syncNow({ driver:t, person:'p-kd', device:'dev-b', records:{}, learner:mkL({}), now:200 });
      const seen1 = Object.keys(rb1.state.learner.known || {}).join(',');
      // A 取消标记：写墓碑（ts=300），known 里已经没有 alpha
      await ZSync.syncNow({ driver:t, person:'p-kd', device:'dev-a', records:{},
                            learner:mkL({}, { alpha:300 }), now:300 });
      const rb2 = await ZSync.syncNow({ driver:t, person:'p-kd', device:'dev-b', records:{},
                                        learner:rb1.state.learner, now:400 });
      const seen2 = Object.keys(rb2.state.learner.known || {}).join(',');
      const tomb2 = (rb2.state.learner.knownDeleted || {}).alpha;
      // A 重新标记（at=500 > 墓碑 300）→ 墓碑被冲掉，B 又看到
      await ZSync.syncNow({ driver:t, person:'p-kd', device:'dev-a', records:{},
                            learner:mkL({ alpha:{ at:500, why:'manual' } }), now:500 });
      const rb3 = await ZSync.syncNow({ driver:t, person:'p-kd', device:'dev-b', records:{},
                                        learner:rb2.state.learner, now:600 });
      return { seen1, seen2, seen3:Object.keys(rb3.state.learner.known || {}).join(','),
               tomb2, tomb3:(rb3.state.learner.knownDeleted || {}).alpha };
    `);
    check('生词删除跨设备：A 标记 B 可见、A 取消 B 消失、A 再标记 B 又可见（旧码必挂：旧 known 复活）',
      knownTomb.seen1 === 'alpha' && knownTomb.seen2 === '' && knownTomb.seen3 === 'alpha'
      && knownTomb.tomb2 === 300 && !knownTomb.tomb3, knownTomb);

    // ── 17.（§2.1）合并边界：墓碑比旧「活」数据新就不能复活；更晚的重新标记能复活 ──
    const kdEdge = await cdp.eval(`return (() => {
      const older = ZSync.mergeLearner(
        { known:{ alpha:{ at:100 } }, knownDeleted:{ alpha:300 } },
        { known:{ alpha:{ at:100 } } });       // v3 风格：没墓碑字段
      const newer = ZSync.mergeLearner(
        { known:{ alpha:{ at:500 } } },
        { known:{}, knownDeleted:{ alpha:300 } });
      return { revived:!!older.known.alpha, tomb:older.knownDeleted.alpha,
               revived2:!!newer.known.alpha, tomb2:newer.knownDeleted.alpha };
    })();`);
    check('墓碑边界：旧活数据不复活（v3 无字段当空）；更晚的重新标记冲掉墓碑',
      kdEdge.revived === false && kdEdge.tomb === 300 && kdEdge.revived2 === true && !kdEdge.tomb2, kdEdge);

    // ── 18.（§2.2）材料删除跨设备：A 有记录 → B 云端书库有 → A 删 → B 摘掉、不复活 ──
    // 旧代码必挂：没有 matDeleted，B 的 cloudOnly/记录层会一直把云端那条推回来。
    const matTomb = await evalT(cdp, FIXTURE + `
      const t = mkTransport();
      const rec = ZSync.recordOf({
        doc:{ docId:'doc-m1', key:'m1', name:'书.pdf', updatedAt:100 },
        archive:null, position:null, device:'dev-a',
        cloud:{ path:'books/p/doc-m1.pdf', name:'doc-m1.pdf', origName:'书.pdf', size:12, uploadedAt:100, docId:'doc-m1' } });
      await ZSync.syncNow({ driver:t, person:'p-mat', device:'dev-a', records:{'doc-m1':rec}, learner:{}, now:100 });
      const rb1 = await ZSync.syncNow({ driver:t, person:'p-mat', device:'dev-b', records:{}, learner:{}, now:200 });
      const before = ZSync.cloudOnlyOf(rb1.state.records, [], {}).map((x) => x.docId).join(',');
      // A 删材料：不再生成记录，写墓碑 ts=300；B 的文件里那条还在，靠墓碑裁决不进清单
      await ZSync.syncNow({ driver:t, person:'p-mat', device:'dev-a', records:{},
                            learner:{ matDeleted:{'doc-m1':300} }, now:300 });
      const rb2 = await ZSync.syncNow({ driver:t, person:'p-mat', device:'dev-b', records:{},
                                        learner:rb1.state.learner, now:400 });
      const after = ZSync.cloudOnlyOf(rb2.state.records, [], rb2.state.learner.matDeleted)
                      .map((x) => x.docId).join(',');
      return { before, after, tomb:(rb2.state.learner.matDeleted || {})['doc-m1'],
               stillInRecords:!!rb2.state.records['doc-m1'],
               newerRecordWins:ZSync.matTombNewer({'doc-m1':300},'doc-m1',400) };
    `);
    check('材料删除跨设备：B 云端书库有 → A 删后摘掉、不复活；不删对端字节/云端文件',
      matTomb.before === 'doc-m1' && matTomb.after === '' && matTomb.tomb === 300
      && matTomb.stillInRecords === true && matTomb.newerRecordWins === false, matTomb);

    // ── 19.（§3）singleFlight：并发只跑一次、同一结果、结束后可再跑 ──
    const flight = await evalT(cdp, `
      let runs = 0; let release; const gate = new Promise((r) => { release = r; });
      const f = ZSync.singleFlight(async () => { runs++; await gate; return runs; });
      const p1 = f(), p2 = f(), p3 = f();
      const samePromise = (p1 === p2 && p2 === p3);
      release();
      const vals = await Promise.all([p1, p2, p3]);
      const afterFirst = runs;
      const v4 = await f();
      return { samePromise, vals, afterFirst, v4, runs };
    `);
    check('singleFlight：并发 3 次只跑 1 轮、拿到同一结果，结束后可再跑',
      flight.samePromise === true && flight.vals.join(',') === '1,1,1'
      && flight.afterFirst === 1 && flight.v4 === 2 && flight.runs === 2, flight);

    // ── 20.（§3）debounceDelay：60s 防抖；接近 3 分钟截到剩余窗口；到上限立即跑 ──
    const deb = await cdp.eval(`return {
      d0: ZSync.debounceDelay(1000, 1000, { wait:60000, maxWait:180000 }),
      d59: ZSync.debounceDelay(1000, 1000+59000, { wait:60000, maxWait:180000 }),
      d179: ZSync.debounceDelay(1000, 1000+179000, { wait:60000, maxWait:180000 }),
      d180: ZSync.debounceDelay(1000, 1000+180000, { wait:60000, maxWait:180000 }),
      def: ZSync.debounceDelay(0, 100, {}),
    };`);
    check('debounceDelay：平时 60s、179s 处截到剩余 1s、到 180s 立即跑（3 分钟上限）',
      deb.d0 === 60000 && deb.d59 === 60000 && deb.d179 === 1000 && deb.d180 === 0
      && deb.def === 60000, deb);

    // ── 21.（正文 §1.1）索引合并：savedAt 新者胜；缺字段当空；不升 schema ──
    const txtMerge = await cdp.eval(`return (() => {
      const m = ZSync.mergeLearner(
        { texts: { d1: { name:'旧', kind:'epub', key:'k1', size:10, savedAt:100 } } },
        { texts: { d1: { name:'新', kind:'epub', key:'k1', size:20, savedAt:200 },
                   d2: { name:'另一本', kind:'md', key:'k2', size:5, savedAt:1 } } });
      const empty = ZSync.cleanLearner({ texts: null });
      const bad = ZSync.cleanTexts({ d3: { name:'坏值', savedAt:'oops', size:'12', tooBig:'yes' }, d4: null });
      return { d1:m.texts.d1, hasD2:!!m.texts.d2, empty:empty.texts, bad:bad.d3, schema:ZSync.SCHEMA };
    })()`);
    check('正文索引合并：同 docId 取 savedAt 新者；缺字段当空、坏值不污染；schema 仍 4',
      txtMerge.d1.savedAt === 200 && txtMerge.d1.size === 20 && txtMerge.d1.name === '新'
      && txtMerge.hasD2 === true && Object.keys(txtMerge.empty).length === 0
      && txtMerge.bad.savedAt === 0 && txtMerge.bad.size === 12 && !txtMerge.bad.tooBig
      && txtMerge.schema === 4, txtMerge);

    // ── 22.（正文 §1.3/§1.4）拉取清单：本机已有 / tooBig / 墓碑压住都不列 ──
    const txtOnly = await cdp.eval(`return (() => {
      const texts = {
        d1: { key:'k1', name:'本机有', kind:'epub', size:10, savedAt:100 },
        d2: { key:'k2', name:'新正文', kind:'md', size:20, savedAt:300 },
        d3: { key:'k3', name:'超长文', kind:'web', size:30, savedAt:350, tooBig:true },
        d4: { key:'k4', name:'删掉的', kind:'docx', size:40, savedAt:400 },
        d5: { key:'k5', name:'另一篇', kind:'text', size:50, savedAt:250 },
      };
      const list = ZSync.textOnlyOf(texts, ['k1'], { d4: 500 });
      return { ids:list.map(x=>x.docId), first:list[0], still:!!texts.d4 };
    })()`);
    check('正文拉取清单：本机已有/tooBig/墓碑压住的不列，按 savedAt 倒序，索引不删',
      txtOnly.ids.join(',') === 'd2,d5' && txtOnly.first.type === 'text'
      && txtOnly.first.key === 'k2' && txtOnly.still === true, txtOnly);

    // ── 23.（正文 §1.1）索引随 learner 跨设备往返（不另开文件）──
    const txtRound = await evalT(cdp, FIXTURE + `
      const t = mkTransport();
      const A = await ZSync.syncNow({ driver:t, person:'alice', device:'dev-a', records:{},
        learner:{ texts:{ d1:{ name:'正文.docx', kind:'docx', key:'k1', size:12, savedAt:100 } } }, now:1 });
      const B = await ZSync.syncNow({ driver:t, person:'alice', device:'dev-b', records:{},
        learner:{}, now:2 });
      return { atA:A.state.learner.texts.d1, atB:B.state.learner.texts.d1,
               schema:B.state.schema, files:[...cloud.keys()] };
    `);
    check('正文索引随 learner 到另一台设备（B 缺字段也能拿到，不升 schema）',
      !!txtRound.atA && !!txtRound.atB && txtRound.atB.name === '正文.docx'
      && txtRound.atB.key === 'k1' && txtRound.atB.savedAt === 100
      && txtRound.schema === 4 && txtRound.files.join(',') === 'alice/dev-a.json,alice/dev-b.json', txtRound);

    // ── 24.（正文 §1.4）删除不删索引也不删云端文件，只是不再出现──
    const txtDel = await cdp.eval(`return (() => {
      const texts = { d1: { key:'k1', name:'A', kind:'epub', size:10, savedAt:100 } };
      const before = ZSync.textOnlyOf(texts, [], {});
      const after = ZSync.textOnlyOf(texts, [], { d1: 200 });
      const older = ZSync.textOnlyOf(texts, [], { d1: 50 });
      return { before:before.length, after:after.length, older:older.length, indexStill:!!texts.d1 };
    })()`);
    check('正文墓碑：新的墓碑不再列拉取，旧的墓碑压不住；索引与云端文件都不动',
      txtDel.before === 1 && txtDel.after === 0 && txtDel.older === 1
      && txtDel.indexStill === true, txtDel);

    console.log('');
  } catch (err) {
    check('跑完整个流程', false, { err: err.message, stack: String(err.stack || '').slice(0, 500) });
  } finally {
    if (cdp) cdp.close();
    srv.close();
  }

  const failed = results.filter((r) => !r.ok);
  console.log('共 ' + results.length + ' 项，PASS ' + (results.length - failed.length) + ' / FAIL ' + failed.length);
  process.exit(failed.length ? 1 : 0);
})();
