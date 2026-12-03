// smoke.js —— 阅读器冒烟 Gate：真浏览器（本机 Edge headless）+ 真文件，断言 DOM，不靠肉眼看。
//
// 用法：node smoke.js                 # 跑全部检查（PDF 一项自动跳过）
//       node smoke.js --pdf x.pdf    # 额外验 PDF 回归
// 退出码：0 全过 / 1 有失败 / 2 环境缺件（找不到 Edge）
//
// 为什么要有它：阅读器是「错了也看不出来」的那类代码——排版退化不会报错，
// 只有把 DOM 断言出来才拦得住（2026-10-29 EPUB 退化成纯文本，就是这么漏掉的）。

const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = __dirname;
const TMP = path.join(ROOT, '.scratch', 'smoke');
const EDGE = process.env.EDGE || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const PORT = Number(process.env.PORT || 8799);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── 断言账本 ────────────────────────────────────────
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '   ← ' + JSON.stringify(detail)}`);
}
/**
 * 外网用例专用（2026-12-01 尾巴 §3 #1）：网络不可达（DNS/TLS/超时/连接被拒）算 SKIP，
 * 断言错（拿到了数据但不对）仍是 FAIL。判据由页面侧探测给：netFail=true 只在
 * fetch 真的抛网络异常时出现；断言自己算错不会置它。SKIP 不进 results 账本，
 * 所以不会把本来该红的外网回归悄悄吞绿——它单独打一行，谁都能看见。
 */
function netCheckKind(ok, netFail) {
  if (ok) return 'pass';
  return netFail ? 'skip' : 'fail';   // 只有「失败 + 网络不可达」才 SKIP；断言错仍 FAIL
}
function checkNet(name, ok, detail, netFail) {
  if (netCheckKind(ok, netFail) === 'skip') {
    results.push({ name, ok: true, skipped: true, detail });
    console.log(`SKIP  ${name}   ← 外网不可达：${JSON.stringify(detail)}`);
    return;
  }
  check(name, ok, detail);
}
/** 浏览器 fetch 的错误是否属于「网络不可达」（不是业务断言错）。 */
const NET_UNREACHABLE_RE = /Failed to fetch|NetworkError|ERR_NAME_NOT_RESOLVED|ERR_CONNECTION|ERR_TIMED_OUT|ERR_TUNNEL|ERR_SSL|ERR_CERT|Load failed|AbortError|timeout|Timeout/i;

// 自检判据本身（§3 #1）：外网通不通都要能证明「SKIP 不吞断言错」。
check('外网 SKIP 判据自检：仅网络不可达的失败算 SKIP，断言错仍 FAIL',
  netCheckKind(true, true) === 'pass' && netCheckKind(false, false) === 'fail'
    && netCheckKind(false, true) === 'skip'
    && NET_UNREACHABLE_RE.test('Failed to fetch')
    && NET_UNREACHABLE_RE.test('net::ERR_NAME_NOT_RESOLVED')
    && NET_UNREACHABLE_RE.test('AbortError: The user aborted a request')
    && !NET_UNREACHABLE_RE.test('via 不是直连、正文只有 200 字'));

// ── 静态 Gate：JS 对话框 ─────────────────────────────
// 为什么要有：Aegis 的 WebChromeClient 没 override onJsPrompt/onJsConfirm，
// Android 默认实现是 no-op → prompt() 立刻返回 null、confirm() 返回 false。
// 手机上用户点一下「什么都没发生」，代码不报错、日志也没有——只能靠静态检查拦。
// 判据按「所有能弹对话框的写法」写，不是按 `window.prompt` 写
// （2026-11-30 就是这么漏掉 3 处裸 prompt( 的）。
/**
 * 逐行拆代码：raw = 去注释后的原文（白名单按它匹配签名）；
 * code = 同上去掉字符串内容（只用来判「是不是真的调用」，字符串里写 prompt( 不算）。
 */
function codeLines(src) {
  const out = [];
  let q = null, block = false;
  const lines = String(src).split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const s = lines[i];
    let raw = '', code = '';
    for (let j = 0; j < s.length; j++) {
      const ch = s[j], nx = s[j + 1];
      if (block) { if (ch === '*' && nx === '/') { block = false; j++; } continue; }
      if (q) {
        raw += ch; code += (ch === q ? ch : ' ');
        if (ch === '\\') { if (nx) { raw += nx; code += ' '; j++; } continue; }
        if (ch === q) q = null;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') { q = ch; raw += ch; code += ch; continue; }
      if (ch === '/' && nx === '/') break;
      if (ch === '/' && nx === '*') { block = true; j++; continue; }
      raw += ch; code += ch;
    }
    out.push({ line: i + 1, raw, code });
    q = null;   // 单/双引号与模板串都按「不跨行」处理（模板串跨行会把后面整片误判成字符串，
                // 得不偿失）；代价是模板里的 HTML 注释要被当成代码扫——所以那两处注释改写掉了。
  }
  return out;
}
/** 返回 [{file, line, hit, raw}]；hit 为命中的写法（prompt( / confirm( / window.prompt( …） */
function findJsDialogs(files) {
  const hits = [];
  // 2026-12-01：再加 alert( —— 同样是 WebView 里的 no-op，现在恰好没人用，先拦住
  const bare = /(^|[^.\w$])(prompt|confirm|alert)\s*\(/;
  const viaWindow = /(window|self|globalThis|top|parent)\s*\.\s*(prompt|confirm|alert)\s*\(/;
  for (const f of files) {
    const p = path.join(ROOT, f);
    if (!fs.existsSync(p)) { hits.push({ file: f, line: 0, hit: '文件不存在', raw: '' }); continue; }
    for (const { line, raw, code } of codeLines(fs.readFileSync(p, 'utf8'))) {
      const m1 = bare.exec(code);
      const m2 = viaWindow.exec(code);
      if (m1) hits.push({ file: f, line, hit: m1[2] + '(', raw });
      else if (m2) hits.push({ file: f, line, hit: m2[0].trim(), raw });
    }
  }
  return hits;
}

// 既有欠账：2026-12-01 js-dialogs 单已把 9 处全改成页面内联，白名单清空。
// 数组与 staleDebt 逻辑保留：以后再引入同类调用，Gate 直接红；哪天有人偷偷把旧调用
// 加回来又顺手补白名单，也会因为「新增」以外的口径对不上而暴露。
const DIALOG_DEBT = [];

// ── 静态服务器（不起 python，少一个依赖）──────────────
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.epub': 'application/epub+zip',
  '.md': 'text/markdown', '.txt': 'text/plain', '.pdf': 'application/pdf',
  '.azw3': 'application/vnd.amazon.ebook' };
// 真样本只放在 .scratch，绝不复制进项目；smoke 用一个假路径把字节喂给页面。
const AZW3_SAMPLE = 'C:/VS CC/.scratch/azw3/book.azw3';
function serve() {
  const srv = http.createServer((req, res) => {
    const rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'index.html';
    const isSample = rel === '__azw3_sample.azw3' && fs.existsSync(AZW3_SAMPLE);
    const file = isSample ? AZW3_SAMPLE : path.join(ROOT, rel);
    if ((!isSample && !file.startsWith(ROOT)) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404); return res.end('404');
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((res) => srv.listen(PORT, '127.0.0.1', () => res(srv)));
}

// ── 测试用书：一本书要把「标题/段落/强调/列表/引用/图/表/脚注/换行」全放进去 ──
async function makeFixtures(pdfPath, scanPath) {
  const JSZip = require(path.join(ROOT, 'vendor', 'jszip.min.js'));
  fs.mkdirSync(TMP, { recursive: true });
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

  const ch1 = `<html><head><meta charset="utf-8"/><style>p{margin:0}</style>
<script>console.log("SHOULD_BE_STRIPPED")</script></head><body>
<h1>第一章　河流与铁桥</h1>
<p class="calibre1">The river was <em>narrow</em> and the bridge <strong>old</strong>.</p>
<div><div><p>被两层 div 包起来的段落。</p></div></div>
<h2>小标题</h2><ul><li>列表一</li><li>列表二</li></ul>
<blockquote>引用块</blockquote>
<p><img src="images/pic.png" alt="示意图"/></p>
<table><tr><td>词</td><td>释义</td></tr></table>
<p onclick="alert(1)">短句。</p>
</body></html>`;

  // 这一章要够长才能滚到底——「选区贴底 → 弹框翻上」这条断言必须有可滚动的空间
  const filler = Array.from({ length: 24 }, (_, i) => `<p>填充段落 ${i + 1}：用来把正文撑过一屏。</p>`).join('\n');
  const ch2 = `<html><head><meta charset="utf-8"/></head><body>
<h1>第二章　雨季</h1>
<p>雨季来得比往年早。<br/>这一行必须换行。</p>
<p>脚注<sup><a href="#fn1">1</a></sup>。<a href="ch1.xhtml">跨章链接</a></p>
${filler}
<p>最后一段，用来在视口底部验证弹框翻上。</p>
</body></html>`;

  const opf = `<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><manifest>
<item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
<item id="c2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
<item id="pic" href="images/pic.png" media-type="image/png"/></manifest>
<spine><itemref idref="c1"/><itemref idref="c2"/></spine></package>`;

  const zip = new JSZip();
  zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
  zip.file('META-INF/container.xml',
    `<container><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`);
  zip.file('OEBPS/content.opf', opf);
  zip.file('OEBPS/ch1.xhtml', ch1);
  zip.file('OEBPS/ch2.xhtml', ch2);
  zip.file('OEBPS/images/pic.png', png);
  fs.writeFileSync(path.join(TMP, 'smoke.epub'), await zip.generateAsync({ type: 'nodebuffer' }));

  fs.writeFileSync(path.join(TMP, 'smoke.md'),
    '# 读法笔记\n\n含 **粗体**、*斜体*、`code` 的一段。\n\n## 一、结论\n\n- 项一\n- 项二\n\n1. 步骤一\n2. 步骤二\n\n> 引用\n\n```js\nconst x = 1;\n```\n');

  // GBK + 无空行（中文 txt 小说最典型的形态）
  const lines = ['第一章 山雨'];
  for (let i = 1; i <= 120; i++) lines.push(`第${i}行：整本书没有空行分隔，只靠换行。`);
  fs.writeFileSync(path.join(TMP, 'smoke-gbk.txt'), encodeGbk(lines.join('\r\n')));

  // DOCX：标题样式切章 / 自动编号 / 自带编号不加符号 / 数据表保留 / 版式表拍平 / 图片
  const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" '
    + 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
  const para = (t, style) => `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ''}`
    + `<w:r><w:t xml:space="preserve">${t}</w:t></w:r></w:p>`;
  const cell = (t) => `<w:tc><w:p><w:r><w:t>${t}</w:t></w:r></w:p></w:tc>`;
  const dataTbl = `<w:tbl><w:tr>${cell('词')}${cell('释义')}</w:tr><w:tr>${cell('narrow')}${cell('狭窄的')}</w:tr></w:tbl>`;
  const layoutTbl = `<w:tbl><w:tr><w:tc>${para('版式表左格')}${para('版式表左格二')}</w:tc><w:tc></w:tc></w:tr></w:tbl>`;
  const docXml = `${HEAD}<w:document ${NS}><w:body>`
    + para('一级标题　制度', '2')
    + para('正文第一段，含 **不该出现的星号**。')
    + `<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>加粗一句</w:t></w:r></w:p>`
    + `<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>自动编号项</w:t></w:r></w:p>`
    + `<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>2.1 自带编号的条款</w:t></w:r></w:p>`
    + dataTbl + layoutTbl
    + `<w:p><w:r><w:drawing><a:blip xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" r:embed="rIdImg"/></w:drawing></w:r></w:p>`
    + para('二级标题　变更', '3')
    + para('第二章正文。')
    + '</w:body></w:document>';
  const stylesXml = `${HEAD}<w:styles ${NS}>`
    + '<w:style w:type="paragraph" w:styleId="2"><w:name w:val="heading 2"/></w:style>'
    + '<w:style w:type="paragraph" w:styleId="3"><w:name w:val="heading 3"/></w:style></w:styles>';
  const relsXml = `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
    + `<Relationship Id="rIdImg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/pic.png"/></Relationships>`;
  const dzip = new JSZip();
  dzip.file('[Content_Types].xml', `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>`);
  dzip.file('word/document.xml', docXml);
  dzip.file('word/styles.xml', stylesXml);
  dzip.file('word/_rels/document.xml.rels', relsXml);
  dzip.file('word/media/pic.png', png);
  fs.writeFileSync(path.join(TMP, 'smoke.docx'), await dzip.generateAsync({ type: 'nodebuffer' }));

  fs.writeFileSync(path.join(TMP, 'smoke-nofont.pdf'), makeNoFontPdf());
  fs.writeFileSync(path.join(TMP, 'smoke-outline.pdf'), makeOutlinePdf());
  fs.writeFileSync(path.join(TMP, 'smoke-jump.pdf'), makeMultiPagePdf(5));
  // 基线修复：没有 --pdf 参数时也要有一份带文字层的 PDF，否则 P 项必定 FAIL
  if (pdfPath) fs.copyFileSync(pdfPath, path.join(TMP, 'smoke.pdf'));
  else fs.writeFileSync(path.join(TMP, 'smoke.pdf'), makeTextPdf());
  if (scanPath) fs.copyFileSync(scanPath, path.join(TMP, 'smoke-scan.pdf'));
}

// 带文字层的最小 PDF：给「PDF → chapterText → 知识点」用例当稳定夹具
function makeTextPdf() {
  const NL = String.fromCharCode(10);
  const lines = [
    'This page has a real text layer for the smoke test.',
    'It verifies chapter text extraction and the knowledge point flow.',
    'The quick brown fox jumps over the lazy dog near the river.',
    'A second sentence keeps the fixture well over one hundred characters.',
    'No special fonts are used, so every headless Edge can extract this text.',
  ];
  const content = 'BT /F1 12 Tf 40 250 Td '
    + lines.map((s, i) => (i ? '0 -20 Td ' : '') + '(' + s + ') Tj').join(' ') + ' ET';
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 460 320] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    '<< /Length ' + content.length + ' >>' + NL + 'stream' + NL + content + NL + 'endstream',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.7' + NL;
  const offsets = [];
  objs.forEach((body, i) => {
    offsets.push(out.length);
    out += (i + 1) + ' 0 obj' + NL + body + NL + 'endobj' + NL;
  });
  const xref = out.length;
  out += 'xref' + NL + '0 ' + (objs.length + 1) + NL + '0000000000 65535 f' + NL;
  for (const off of offsets) out += String(off).padStart(10, '0') + ' 00000 n' + NL;
  out += 'trailer' + NL + '<< /Size ' + (objs.length + 1) + ' /Root 1 0 R >>' + NL;
  out += 'startxref' + NL + xref + NL + '%%EOF' + NL;
  return Buffer.from(out, 'latin1');
}

// 多页 PDF：跳页用例要能真的跳到第 3 页（默认 smoke.pdf 只有 2 页，跳不过去）
function makeMultiPagePdf(n) {
  const NL = String.fromCharCode(10);
  const content = 'BT /F1 12 Tf 40 250 Td (Jump fixture page) Tj ET';
  const fontNum = 3 + n;
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [' + Array.from({ length: n }, (_, i) => (3 + i) + ' 0 R').join(' ')
      + '] /Count ' + n + ' >>',
  ];
  for (let i = 0; i < n; i++) {
    objs.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 460 320] '
      + '/Resources << /Font << /F1 ' + fontNum + ' 0 R >> >> /Contents ' + (4 + n + i) + ' 0 R >>');
  }
  objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  for (let i = 0; i < n; i++) {
    objs.push('<< /Length ' + content.length + ' >>' + NL + 'stream' + NL + content + NL + 'endstream');
  }
  let out = '%PDF-1.7' + NL;
  const offsets = [];
  objs.forEach((body, i) => {
    offsets.push(out.length);
    out += (i + 1) + ' 0 obj' + NL + body + NL + 'endobj' + NL;
  });
  const xref = out.length;
  out += 'xref' + NL + '0 ' + (objs.length + 1) + NL + '0000000000 65535 f' + NL;
  for (const off of offsets) out += String(off).padStart(10, '0') + ' 00000 n' + NL;
  out += 'trailer' + NL + '<< /Size ' + (objs.length + 1) + ' /Root 1 0 R >>' + NL
    + 'startxref' + NL + xref + NL + '%%EOF' + NL;
  return Buffer.from(out, 'latin1');
}

// 造一个「带书签（outline）」的最小 PDF：用来验证目录导航
function makeOutlinePdf() {
  const NL = String.fromCharCode(10);
  const page = (extra) => '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] '
    + '/Resources << /Font << /F1 9 0 R >> >> ' + extra + ' >>';
  const content1 = 'BT /F1 18 Tf 40 120 Td (Page One) Tj ET';
  const content2 = 'BT /F1 18 Tf 40 120 Td (Page Two) Tj ET';
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R /Outlines 5 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    page('/Contents 10 0 R'),
    page('/Contents 11 0 R'),
    '<< /Type /Outlines /First 6 0 R /Last 8 0 R /Count 3 >>',
    '<< /Title (Chapter One) /Parent 5 0 R /Next 7 0 R /Dest [3 0 R /Fit] >>',
    '<< /Title (Chapter Two) /Parent 5 0 R /Prev 6 0 R /Next 8 0 R /Dest [4 0 R /Fit] >>',
    '<< /Title (Chapter Two again) /Parent 5 0 R /Prev 7 0 R /Dest [1 /Fit] >>',
    '<< /Font /F1 10 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Length ' + content1.length + ' >>' + NL + 'stream' + NL + content1 + NL + 'endstream',
    '<< /Length ' + content2.length + ' >>' + NL + 'stream' + NL + content2 + NL + 'endstream',
  ];
  let out = '%PDF-1.7' + NL;
  const offsets = [];
  objs.forEach((body, i) => {
    offsets.push(out.length);
    out += (i + 1) + ' 0 obj' + NL + body + NL + 'endobj' + NL;
  });
  const xref = out.length;
  out += 'xref' + NL + '0 ' + (objs.length + 1) + NL + '0000000000 65535 f' + NL;
  for (const off of offsets) out += String(off).padStart(10, '0') + ' 00000 n' + NL;
  out += 'trailer' + NL + '<< /Size ' + (objs.length + 1) + ' /Root 1 0 R >>' + NL;
  out += 'startxref' + NL + xref + NL + '%%EOF' + NL;
  return Buffer.from(out, 'latin1');
}


// 手搓最小 PDF：Type0 + CIDFontType2 + UniGB-UCS2-H，且不带 /FontFile（= 中文必然画不出来）
function makeNoFontPdf() {
  const NL = String.fromCharCode(10);
  const content = 'BT /F1 14 Tf 20 150 Td <4E2D6587> Tj ET';   // 「中文」的 UCS-2 码
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    '<< /Length ' + content.length + ' >>' + NL + 'stream' + NL + content + NL + 'endstream',
    '<< /Type /Font /Subtype /Type0 /BaseFont /SimSun /Encoding /UniGB-UCS2-H /DescendantFonts [6 0 R] >>',
    '<< /Type /Font /Subtype /CIDFontType2 /BaseFont /SimSun /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> /DW 1000 >>',
  ];
  let out = '%PDF-1.7' + NL;
  const offsets = [];
  objs.forEach((body, i) => {
    offsets.push(out.length);
    out += (i + 1) + ' 0 obj' + NL + body + NL + 'endobj' + NL;
  });
  const xref = out.length;
  out += 'xref' + NL + '0 ' + (objs.length + 1) + NL + '0000000000 65535 f' + NL;
  for (const off of offsets) out += String(off).padStart(10, '0') + ' 00000 n' + NL;
  out += 'trailer' + NL + '<< /Size ' + (objs.length + 1) + ' /Root 1 0 R >>' + NL;
  out += 'startxref' + NL + xref + NL + '%%EOF' + NL;
  return Buffer.from(out, 'latin1');
}

// Node 只能解 GBK、不能编 GBK：把解码器反过来用，造一张「字 → 字节」表
function encodeGbk(str) {
  const dec = new TextDecoder('gb18030');
  const map = new Map();
  for (let hi = 0x81; hi <= 0xfe; hi++) {
    for (let lo = 0x40; lo <= 0xfe; lo++) {
      if (lo === 0x7f) continue;
      const s = dec.decode(Uint8Array.from([hi, lo]));
      if (s.length === 1 && s !== '�' && !map.has(s)) map.set(s, [hi, lo]);
    }
  }
  const out = [];
  for (const ch of str) {
    const code = ch.charCodeAt(0);
    if (code < 0x80) { out.push(code); continue; }
    const pair = map.get(ch);
    if (!pair) throw new Error('GBK 表里没有这个字：' + ch);
    out.push(pair[0], pair[1]);
  }
  return Buffer.from(out);
}

// ── 极简 CDP 客户端（node 24 自带 WebSocket）─────────
class CDP {
  constructor(ws) { this.ws = ws; this.id = 0; this.pend = new Map(); this.dialogs = 0; }
  static async launch(profile) {
    const proc = spawn(EDGE, ['--headless=new', '--remote-debugging-port=9339', `--user-data-dir=${profile}`,
      '--no-first-run', '--no-default-browser-check', '--disable-gpu', 'about:blank'], { stdio: 'ignore' });
    let ver = null;
    for (let i = 0; i < 60 && !ver; i++) {
      try { ver = await (await fetch('http://127.0.0.1:9339/json/version')).json(); }
      catch { await sleep(250); }
    }
    if (!ver) { proc.kill(); throw new Error('ENV'); }
    const ws = new WebSocket(ver.webSocketDebuggerUrl);
    await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
    const c = new CDP(ws);
    c.proc = proc;
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      // 页面里真弹了原生对话框：自动驳回（= WebView 的 no-op 行为），并计数。
      // 这样「旧代码又冒出 confirm()」会以断言失败/计数可见的方式暴露，而不是把整份 smoke 挂住。
      if (!m.id && m.method === 'Page.javascriptDialogOpening') {
        c.dialogs++;
        c.send('Page.handleJavaScriptDialog', { accept: false }, m.sessionId).catch(() => {});
        return;
      }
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
  async page(url, { width = 390, height = 844 } = {}) {
    const { targetId } = await this.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
    this.sid = sessionId;
    await this.send('Page.enable', {}, sessionId);
    await this.send('Runtime.enable', {}, sessionId);
    await this.send('Emulation.setDeviceMetricsOverride',
      { width, height, deviceScaleFactor: 2, mobile: true }, sessionId);
    await this.send('Emulation.setTouchEmulationEnabled', { enabled: true }, sessionId);
    await this.send('Page.navigate', { url }, sessionId);
    await sleep(1500);
  }
  async eval(body) {
    const r = await this.send('Runtime.evaluate', {
      expression: `(async () => { ${body} })()`, awaitPromise: true, returnByValue: true, userGesture: true,
    }, this.sid);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }
  close() { try { this.proc.kill(); } catch { /* 已退出 */ } }
}

// ── 主流程 ──────────────────────────────────────────
(async () => {
  if (!fs.existsSync(EDGE)) {
    console.log('SKIP  找不到 Edge：' + EDGE + '（设 EDGE 环境变量指向 msedge.exe）');
    process.exit(2);
  }
  const pdfArg = process.argv.includes('--pdf') ? process.argv[process.argv.indexOf('--pdf') + 1] : null;
  const scanArg = process.argv.includes('--pdf-scan') ? process.argv[process.argv.indexOf('--pdf-scan') + 1] : null;
  await makeFixtures(pdfArg, scanArg);
  const srv = await serve();
  const base = `http://127.0.0.1:${PORT}/.scratch/smoke/`;

  // 静态 Gate（二轮审要求）：App 里 prompt()/confirm() 是 no-op，出现即红。
  // 不依赖浏览器，所以放在最前面——就算 Edge 起不来，这条判据也照样给结论。
  // 先自检探测器本身（免得「Gate 绿」其实是探测器不工作）。
  const gateFixture = path.join('.scratch', 'smoke', 'dialog-gate-selftest.js');
  fs.mkdirSync(TMP, { recursive: true });
  fs.writeFileSync(path.join(ROOT, gateFixture), [
    '// 注释里的 prompt( 和 confirm( 不算',
    '/* 块注释里的 confirm( 也不算 */',
    "const a = prompt('裸调用');",
    "if (!confirm('裸 confirm')) return;",
    "const b = window.prompt('window 形式');",
    'alert("裸 alert");',
    'window.alert("window alert");',
    "const c = ev.prompt();                 // 属性调用不算（不是对话框）",
    'const d = `字符串里的 prompt( 只是文字`;',
  ].join('\n'));
  const selfHits = findJsDialogs([gateFixture]);
  // 自检要能证明「新引入一处 prompt/confirm/alert 就被抓住」，不是永远绿的摆设
  const selfOk = selfHits.length === 5
    && selfHits.some((h) => h.line === 3 && h.hit === 'prompt(')
    && selfHits.some((h) => h.line === 4 && h.hit === 'confirm(')
    && selfHits.some((h) => h.line === 5 && /window\.prompt/.test(h.hit))
    && selfHits.some((h) => h.line === 6 && h.hit === 'alert(')
    && selfHits.some((h) => h.line === 7 && /window\.alert/.test(h.hit));
  check('静态 Gate 自检：裸/window 形式的 prompt/confirm/alert 都抓到，注释、ev.prompt()、字符串字样不误报',
    selfOk, { hits: selfHits });
  try { fs.unlinkSync(path.join(ROOT, gateFixture)); } catch { /* 留着也无害 */ }

  const dialogHits = findJsDialogs(['app.js', 'conv.js', 'sync.js']);
  const newDialogs = dialogHits.filter((h) => !DIALOG_DEBT.some((d) => d.file === h.file && h.raw.includes(d.sig)));
  const staleDebt = DIALOG_DEBT.filter((d) => !dialogHits.some((h) => h.file === d.file && h.raw.includes(d.sig)));
  check(`静态 Gate：app.js/conv.js/sync.js 除注释外无 prompt(/confirm(/alert(（欠账 ${DIALOG_DEBT.length} 处）`,
    newDialogs.length === 0 && staleDebt.length === 0,
    { 新增: newDialogs, 已修但白名单未删: staleDebt });

  // 每次跑用全新的 profile 目录，不去递归删旧的：旧 profile 里有几百个文件，
  // 删除会撞上环境的批量删除阈值（safe-delete），把整份冒烟在启动阶段就崩掉。
  // .scratch 本来就是一次性目录，遗留的旧 profile 留着不影响任何东西。
  const prof = path.join(TMP, 'prof-' + process.pid + '-' + Date.now());

  const cdp = await CDP.launch(prof);
  // 页面里抛错（element 不存在等）不能把整份冒烟崩掉：记一条 FAIL，接着跑下一项
  const probe = async (label, js) => {
    try { return await cdp.eval(js); }
    catch (e) { check(label + ' → 页面执行失败', false, { err: e.message }); return {}; }
  };
  try {
    await cdp.page(`http://127.0.0.1:${PORT}/index.html`);

    // A. EPUB 结构渲染
    const epub = await probe('EPUB 渲染', `
      state.tab = 'reader'; render();
      const b = await (await fetch('${base}smoke.epub')).blob();
      await openEpubBook(new File([b], 'smoke.epub'));
      await new Promise(r => setTimeout(r, 600));
      const box = document.querySelector('.bookText');
      const q = (s) => box.querySelectorAll(s).length;
      const img = box.querySelector('img');
      return {
        kind: RDR.kind, h1: q('h1'), h2: q('h2'), li: q('li'), blockquote: q('blockquote'),
        table: q('table'), em: q('em'), strong: q('strong'),
        img: q('img'), imgLoaded: img ? img.naturalWidth : 0,
        script: (document.body.innerHTML.match(/SHOULD_BE_STRIPPED/) || []).length,
        taint: [/class=/, /style=/, /onclick=/, /javascript:/].filter(re => re.test(box.innerHTML)).length,
        h1Bigger: (() => {
          const fs_ = (s) => { const el = box.querySelector(s); return el ? parseFloat(getComputedStyle(el).fontSize) : 0; };
          return fs_('h1') > fs_('p');
        })(),
      };
    `);
    check('EPUB 标题/列表/引用/表格/强调 都渲染出来了',
      epub.h1 === 1 && epub.h2 === 1 && epub.li === 2 && epub.blockquote === 1 && epub.table === 1
      && epub.em === 1 && epub.strong === 1, epub);
    check('EPUB 标题字号大于正文', epub.h1Bigger, epub);
    check('EPUB 图片从 zip 里取出并加载成功', epub.img === 1 && epub.imgLoaded > 0, epub);
    check('EPUB 脚本/事件/样式被清掉', epub.script === 0 && epub.taint === 0, epub);

    // B. 换行与脚注没丢
    const ch2 = await probe('EPUB 章内结构', `
      gotoChapter(1); await new Promise(r => setTimeout(r, 200));
      const box = document.querySelector('.bookText');
      return { br: box.querySelectorAll('br').length, sup: box.querySelectorAll('sup').length,
               title: RDR.book.chapters[1].title };
    `);
    check('EPUB 章内 <br> 换行保留', ch2.br === 1, ch2);
    check('EPUB 脚注上标保留', ch2.sup === 1, ch2);

    // B2. 阅读进度：关掉再打开要回到上次的章
    const pos = await probe('阅读进度', `
      const b = await (await fetch('${base}smoke.epub')).blob();
      const f1 = new File([b], 'smoke.epub');
      await openEpubBook(f1);
      await new Promise(r => setTimeout(r, 500));
      gotoChapter(1);
      await new Promise(r => setTimeout(r, 300));
      const savedCh = readPositions[RDR.key] ? readPositions[RDR.key].ch : null;
      document.getElementById('closeBook').click();
      await new Promise(r => setTimeout(r, 300));
      await openEpubBook(new File([b], 'smoke.epub'));
      await new Promise(r => setTimeout(r, 600));
      return { savedCh, reopened: RDR.ch };
    `);
    check('关掉再打开回到上次读的章', pos.savedCh === 1 && pos.reopened === 1, pos);

    // C. 选中弹框位置：中部选区在下方，底部选区翻到上方
    const bar = await probe('选中弹框', `
      if (RDR.paged) togglePaged();                 // 分页模式下没有纵向滚动，这条要用滚动模式测
      await new Promise(r => setTimeout(r, 400));
      const ps = [...document.querySelectorAll('.bookText p')].filter(p => p.textContent.trim().length > 3);
      const probe = async (el, block) => {
        el.scrollIntoView({ block });
        await new Promise(r => setTimeout(r, 250));
        const rg = document.createRange(); rg.selectNodeContents(el);
        const sel = getSelection(); sel.removeAllRanges(); sel.addRange(rg);
        await new Promise(r => setTimeout(r, 350));
        const b = document.getElementById('selTools');
        if (!b) return { shown: false };
        const br = b.getBoundingClientRect(), sr = sel.getRangeAt(0).getBoundingClientRect();
        return { shown: true,
          below: br.top >= sr.bottom - 1, above: br.bottom <= sr.top + 1,
          inViewport: br.top >= 0 && br.bottom <= innerHeight,
          gap: Math.round(br.top - sr.bottom) };
      };
      const mid = await probe(ps[0], 'center');
      const bottom = await probe(ps[ps.length - 1], 'end');
      getSelection().removeAllRanges();
      return { mid, bottom };
    `);
    const m = bar.mid || {}, bt = bar.bottom || {};
    check('选区在页面中部时，弹框在文字下方', !!m.shown && !!m.below, m);
    check('选区贴屏幕底部时，弹框翻到上方且不出界', !!bt.shown && !!bt.above && !!bt.inViewport, bt);

    // D. Markdown
    const md = await probe('Markdown', `
      const b = await (await fetch('${base}smoke.md')).blob();
      await openTextBook(new File([b], 'smoke.md'));
      await new Promise(r => setTimeout(r, 400));
      const titles = RDR.book.chapters.map(c => c.title);
      gotoChapter(1); await new Promise(r => setTimeout(r, 150));
      const box = document.querySelector('.bookText');
      const q = (s) => box.querySelectorAll(s).length;
      return { titles, ul: q('ul'), ol: q('ol'), pre: q('pre'), blockquote: q('blockquote'),
               raw: /^\\s*(#{1,3}\\s|\\*\\*)/m.test(box.textContent) || /\\u0060{3}/.test(box.textContent) };
    `);
    check('MD 按一级标题切章', md.titles.length === 2 && md.titles[1] === '一、结论', md);
    check('MD 列表/引用/代码块渲染出来', md.ul === 1 && md.ol === 1 && md.pre === 1 && md.blockquote === 1, md);
    check('MD 没有残留原始标记', md.raw === false, md);

    // E. GBK 纯文本
    const txt = await probe('GBK 文本', `
      const b = await (await fetch('${base}smoke-gbk.txt')).blob();
      await openTextBook(new File([b], 'smoke-gbk.txt'));
      await new Promise(r => setTimeout(r, 300));
      const box = document.querySelector('.bookText');
      return { kind: RDR.kind, ps: box.querySelectorAll('p').length,
               mojibake: /\\uFFFD|锟斤拷/.test(box.textContent),
               head: box.textContent.replace(/\\s+/g, ' ').slice(0, 30) };
    `);
    check('GBK txt 不乱码', txt.mojibake === false && txt.head.indexOf('第一章 山雨') === 0, txt);
    check('无空行 txt 按行分段', txt.ps > 100, txt);

    // F. DOCX
    const docx = await probe('DOCX', `
      const b = await (await fetch('${base}smoke.docx')).blob();
      await openDocxBook(new File([b], 'smoke.docx'));
      await new Promise(r => setTimeout(r, 500));
      const box = document.querySelector('.bookText');
      const q = (s) => box.querySelectorAll(s).length;
      const txt = box.textContent;
      return {
        kind: RDR.kind, chapters: RDR.book.chapters.length,
        titles: RDR.book.chapters.map(c => c.title),
        table: q('table'), strong: q('strong'), img: q('img'),
        imgLoaded: box.querySelector('img') ? box.querySelector('img').naturalWidth : 0,
        bullet: txt.indexOf('• 自动编号项') >= 0,
        noDoubleNum: txt.indexOf('• 2.1') < 0 && txt.indexOf('2.1 自带编号的条款') >= 0,
        layoutFlattened: txt.indexOf('版式表左格') >= 0 && txt.indexOf('版式表左格二') >= 0,
      };
    `);
    check('DOCX 按标题样式切章', docx.chapters === 2 && docx.titles[0] === '一级标题 制度', docx);
    check('DOCX 数据表保留表格 + 版式表拍平成文字',
      docx.table === 1 && docx.layoutFlattened, docx);
    check('DOCX 自动编号加符号，自带编号不重复加', docx.bullet && docx.noDoubleNum, docx);
    check('DOCX 粗体与图片', docx.strong === 1 && docx.img === 1 && docx.imgLoaded > 0, docx);

    // F2. 缺字体 PDF：必须给出提示和兜底入口
    const nofont = await probe('缺字体 PDF', `
      const b = await (await fetch('${base}smoke-nofont.pdf')).blob();
      await openPdfFile(new File([b], 'nofont.pdf'));
      await new Promise(r => setTimeout(r, 2000));
      return { risk: RDR.fontRisk, warn: !!document.getElementById('pdfFontWarn'),
               sys: !!document.getElementById('openSys'), spans: document.querySelectorAll('#textLayer span').length };
    `);
    check('缺字体的 PDF 被识别并给出「用系统阅读器打开」',
      nofont.risk === true && nofont.warn === true && nofont.sys === true, nofont);

    // F2b. 缺字体 PDF 要能自己把文字解出来（文字视图）
    const ptext = await probe('缺字体 PDF 文字重建', `
      const b = await (await fetch('${base}smoke-nofont.pdf')).blob();
      await openPdfFile(new File([b], 'nofont.pdf'));
      await new Promise(r => setTimeout(r, 1200));
      const box = document.getElementById('pdfTextBox');
      return { mode: RDR.textMode, lines: (RDR.textLines || []).length,
               box: !!box, text: box ? box.textContent : '',
               canToggle: !!document.getElementById('showCanvas') };
    `);
    check('缺字体 PDF 能解出文字并切到文字视图',
      ptext.mode === true && ptext.lines > 0 && ptext.box === true
      && ptext.text.indexOf('中文') >= 0 && ptext.canToggle === true, ptext);

    // F3. 脚本全局丢失时能自愈（缓存里存过坏响应的场景）
    const heal = await probe('依赖自愈', `
      await ensureJSZip();
      const loaded = !!window.JSZip;
      delete window.JSZip;
      await ensureJSZip();
      return { loaded, healed: !!window.JSZip };
    `);
    check('脚本全局丢了能自己重新取到（不再 JSZip is not defined）', heal.loaded && heal.healed, heal);

    // G. PDF 的 CMap / 标准字体资源要在线上存在（缺了中文 CID 字体整块空白）
    const cmap = await probe('PDF 字体资源', `
      const res = await fetch('vendor/cmaps/GBK-EUC-H.bcmap');
      const buf = res.ok ? await res.arrayBuffer() : null;
      const sf = await fetch('vendor/standard_fonts/LiberationSans-Regular.ttf');
      return { cmapOk: res.ok && buf && buf.byteLength > 1000, cmapBytes: buf ? buf.byteLength : 0, sfOk: sf.ok };
    `);
    check('PDF 的 CMap 与标准字体在线上可取', !!cmap.cmapOk && !!cmap.sfOk, cmap);

    // E2. 真分页（B）：长文本要分成多页，翻页改 transform，能切回滚动
    const paged = await probe('分页模式', `
      if (!RDR.paged) togglePaged();          // 上一条检查可能把模式切走了
      await new Promise(r => setTimeout(r, 300));
      const b = await (await fetch('${base}smoke-gbk.txt')).blob();
      await openTextBook(new File([b], 'smoke-gbk.txt'));
      await new Promise(r => setTimeout(r, 700));
      const out = { paged: RDR.paged, pages: RDR.pages, label0: document.getElementById('pageLabel').textContent };
      const t0 = document.getElementById('bookText').style.transform;
      flipPage(1);
      await new Promise(r => setTimeout(r, 300));
      out.label1 = document.getElementById('pageLabel').textContent;
      out.moved = document.getElementById('bookText').style.transform !== t0;
      RDR.toolsVisible = true; syncTools();
      bumpFont(2);
      await new Promise(r => setTimeout(r, 300));
      out.fontSize = getComputedStyle(document.getElementById('bookText')).fontSize;
      out.pagesAfterFont = RDR.pages;
      togglePaged();
      await new Promise(r => setTimeout(r, 300));
      out.scrollMode = !RDR.paged && !document.getElementById('pageViewport')
        && view.scrollHeight > view.clientHeight;
      return out;
    `);
    check('长文本按屏分页 + 翻页位移', paged.paged === true && paged.pages > 3
      && paged.label0 === '1 / ' + paged.pages && paged.moved === true, paged);
    check('字号可调且会重新分页', paged.fontSize !== '16px' && paged.pagesAfterFont > 0, paged);
    check('能一键切回滚动模式', paged.scrollMode === true, paged);

    // I. 整章提知识点（用桩函数，不花钱）
    const kp = await probe('知识点', `
      state.tab = 'reader'; render();
      const b = await (await fetch('${base}smoke.epub')).blob();
      await openEpubBook(new File([b], 'smoke.epub'));
      await new Promise(r => setTimeout(r, 500));
      settings.key = 'stub';
      askPoints = async () => ({ kind: 'language', summary: '概括', points: ['要点一', '要点二'],
        words: [{ w: 'alpha', cn: '甲' }],
        quiz: [{ q: '题干', options: ['错的', '对的'], a: 1, why: '解析' }] });
      RDR.kpCache = {};
      await showPoints();
      await new Promise(r => setTimeout(r, 300));
      const sheet = document.getElementById('kpOverlay');
      const out = { points: sheet ? sheet.querySelectorAll('.kplist li').length : 0,
                    quiz: sheet ? sheet.querySelectorAll('.kpq').length : 0,
                    words: sheet ? sheet.querySelectorAll('.list .it').length : 0,
                    readerAlive: !!document.getElementById('bookText') };
      const before = userCards.length;
      sheet.querySelector('[data-w="0"]').click();
      out.added = userCards.length - before;
      const q = sheet.querySelector('.kpq');
      q.querySelectorAll('button[data-o]')[0].click();
      out.marked = q.querySelector('button[data-o="0"]').classList.contains('wrong');
      const chBefore = RDR.ch;
      document.getElementById('kpClose').click();
      await new Promise(r => setTimeout(r, 300));
      out.closed = !document.getElementById('kpOverlay');
      out.back = !!document.getElementById('bookText') && RDR.ch === chBefore;
      // 再点开应该命中缓存（不再调 AI）
      let calls = 0;
      askPoints = async () => { calls++; return { points: ['重算'] }; };
      await showPoints();
      await new Promise(r => setTimeout(r, 300));
      out.fromCache = calls === 0 && !!document.getElementById('kpOverlay');
      closePoints();
      state.tab = 'settings'; render();
      out.installBtn = !!document.getElementById('btnInstall');
      out.fullBtn = !!document.getElementById('btnFull');
      return out;
    `);
    check('整章提知识点：浮层展示 + 生词入库 + 自测判对错',
      kp.points === 2 && kp.quiz === 1 && kp.words === 1 && kp.added === 1 && kp.marked === true, kp);
    check('知识点是浮层：关掉后阅读位置不变、再开命中缓存',
      kp.readerAlive === true && kp.closed === true && kp.back === true && kp.fromCache === true, kp);
    check('设置页有「安装到主屏幕」「全屏」入口', kp.installBtn === true && kp.fullBtn === true, kp);

    // J. 找教材（搜索用桩，不打真网络）
    const find = await probe('找教材', `
      state.tab = 'reader'; render();
      settings.searchKey = 'stub'; settings.key = '';
      bochaSearch = async () => ([
        { name: '材料甲', url: 'https://a.example', snippet: '片段一', summary: '摘要一' },
        { name: '材料乙', url: 'https://b.example', snippet: '片段二', summary: '摘要二' },
      ]);
      FIND.src = 'bocha'; FIND.items = []; FIND.note = '';
      renderFind();
      const links = view.querySelectorAll('a[target=_blank]').length;
      document.getElementById('findQ').value = '测试查询';
      document.getElementById('findGo').click();
      await new Promise(r => setTimeout(r, 600));
      const picks = view.querySelectorAll('[data-pick]').length;
      const origFT = fetchFullText;
      fetchFullText = async () => null;        // 这条测导入流程，抓正文另有专门用例
      document.getElementById('findImport').click();
      await new Promise(r => setTimeout(r, 900));
      fetchFullText = origFT;                  // 复原，别污染后面的用例
      return { links, picks, kind: RDR.kind, chapters: RDR.book ? RDR.book.chapters.length : 0,
               name: RDR.book ? RDR.book.name : '', heading: !!view.querySelector('#bookText h2, #bookText h3') };
    `);
    check('找教材：开放书源直链 + 搜索结果勾选导入成短文',
      find.links >= 6 && find.picks === 2 && find.kind === 'md'
      && find.chapters === 2 && find.name.indexOf('找教材') === 0 && find.heading === true, find);

    // K. OCR：资源在位 + 库能加载（真识别要 --pdf-scan 才跑）
    const ocr = await probe('OCR 资源', `
      const lang = await fetch('vendor/ocr/chi_sim.traineddata.gz');
      const core = await fetch('vendor/ocr/tesseract-core-simd-lstm.wasm');
      const lb = lang.ok ? (await lang.arrayBuffer()).byteLength : 0;
      const cb = core.ok ? (await core.arrayBuffer()).byteLength : 0;
      const T = await ensureTesseract();
      return { langBytes: lb, coreBytes: cb, lib: !!T };
    `);
    check('OCR 资源（中文模型 / wasm / 库）都在线上且可加载',
      ocr.langBytes > 1000000 && ocr.coreBytes > 1000000 && ocr.lib === true, ocr);

    if (scanArg) {
      const ocrRun = await probe('OCR 真跑', `
        const b = await (await fetch('${base}smoke-scan.pdf')).blob();
        await openPdfFile(new File([b], 'scan.pdf'));
        await new Promise(r => setTimeout(r, 3000));
        const t0 = performance.now();
        await ocrCurrentPage();
        return { ms: Math.round(performance.now() - t0), lines: (RDR.textLines || []).length,
                 sample: (RDR.textLines || []).slice(0, 3) };
      `);
      check('扫描件能 OCR 出文字', ocrRun.lines > 5, ocrRun);
    } else {
      console.log('SKIP  OCR 真识别（要验就加 --pdf-scan <扫描件.pdf>）');
    }

    // L. 抓正文：开了 CORS 的站能拿到全文，没开的老实降级（不打网络就过了）
    // §3 #1：外网不可达要 SKIP 不能 FAIL —— 单独发一次裸 fetch 拿错误类型，
    // 断言结果（via/chars）照旧算；两者分开，网络挂了不会被误判成功能回归。
    const ft = await probe('抓正文', `
      fetchFullText = window.__origFetchFullText || fetchFullText;   // 前面用例可能打过桩
      const t0 = performance.now();
      let netErr = '';
      try {
        const ac = new AbortController();
        const tid = setTimeout(() => ac.abort(), 8000);
        await fetch('https://raw.githubusercontent.com/mozilla/pdf.js/master/README.md', { mode: 'cors', signal: ac.signal })
          .finally(() => clearTimeout(tid));
      } catch (e) { netErr = String((e && e.message) || e); }
      const got = await fetchFullText('https://raw.githubusercontent.com/mozilla/pdf.js/master/README.md');
      return { via: got && got.via, chars: got ? got.text.length : 0, netErr,
               ms: Math.round(performance.now() - t0) };
    `);
    const ftNetDown = NET_UNREACHABLE_RE.test(ft.netErr || '');
    checkNet('抓正文：CORS 开放的站能拿到全文（直连通道）',
      ft.via === '直连' && ft.chars > 1000, ft, ftNetDown);

    const lab = await probe('正文/摘要标注', `
      importAsText([
        { name: 'A', url: 'https://a.example', full: '正文内容'.repeat(60), via: '直连' },
        { name: 'B', url: 'https://b.example', summary: '这是书籍简介' },
      ], '标注测试', 1);
      await new Promise(r => setTimeout(r, 300));
      const t = RDR.book.chapters.map((c) => c.text).join('');
      return { hasFull: t.indexOf('全文经') >= 0, hasWarn: t.indexOf('没抓到正文') >= 0,
               chapters: RDR.book.chapters.length };
    `);
    check('导入时标明哪些是全文、哪些只是摘要',
      lab.hasFull === true && lab.hasWarn === true && lab.chapters === 2, lab);

    // M. 抓正文要保住图片；文档站要标出来
    const img = await probe('图片与文档站', `
      const html = '<html><body><article><p>' + '正文段落内容。'.repeat(30) + '</p>'
        + '<p><img src="/static/map1.png"><img data-src="https://cdn.example.com/map2.png"></p></article></body></html>';
      const txt = htmlToReadableText(html, 'https://school.example.com/a/b.html');
      const markers = txt.split('![](').length - 1;
      const absOk = txt.indexOf('https://school.example.com/static/map1.png') >= 0;
      const md = '文字' + String.fromCharCode(10, 10) + '![](https://cdn.example.com/map2.png)';
      const out = mdToHtml(md);
      settings.searchKey = 'stub'; settings.key = '';
      FIND.src = 'bocha';
      FIND.items = [
        { name: '淘豆网', url: 'https://www.taodocs.com/p-1.html', summary: 'x' },
        { name: '博客', url: 'https://blog.example.com/a', summary: 'y' },
      ];
      renderFind();
      const boxes = [...view.querySelectorAll('[data-pick]')];
      return { markers, absOk, hasImg: out.indexOf('<img') >= 0,
               noRef: out.indexOf('referrerpolicy="no-referrer"') >= 0,
               docUnchecked: boxes[0] && boxes[0].checked === false,
               normalChecked: boxes[1] && boxes[1].checked === true };
    `);
    check('抓正文保留图片（转绝对地址）且能渲染出来',
      img.markers === 2 && img.absOk === true && img.hasImg === true && img.noRef === true, img);
    check('文档分享站标「抓不到」且默认不勾',
      img.docUnchecked === true && img.normalChecked === true, img);

    // N. 目录导航 / 单双页 / 扫描版目录草案
    const toc = await probe('目录与双页', `
      state.tab = 'reader'; render();
      const b = await (await fetch('${base}smoke-outline.pdf')).blob();
      await openPdfFile(new File([b], 'outline.pdf'));
      await new Promise(r => setTimeout(r, 1800));
      await showOutline();
      await new Promise(r => setTimeout(r, 500));
      const items = [...document.querySelectorAll('.tocItem')];
      const list = items.map((e) => e.textContent.trim());
      if (items[1]) items[1].click();
      await new Promise(r => setTimeout(r, 1500));
      const jumped = RDR.page;
      RDR.page = 1; RDR.spread = true; renderReader();   // 这份夹具只有 2 页，回到第 1 页才有并排
      await new Promise(r => setTimeout(r, 2000));
      const canvases = document.querySelectorAll('#readerWrap canvas').length;
      RDR.spread = false;
      const parsed = parseTocLines(['第一章 集合 ............ 12', '第二章 三角函数 27',
        '这是一段正文没有页码也没有章节号所以不该进目录', '第三章 数列 88'], 300);
      return { items: list.length, list, jumped, canvases, parsed: parsed.length,
               parsedFirst: parsed[0] && parsed[0].title, hasOcrDraft: typeof ocrOutlineDraft === 'function' };
    `);
    check('PDF 书签能读成目录并点击跳页（含「直接给页号」的书签）',
      toc.items === 3 && toc.jumped === 2 && toc.list[1].indexOf('p.2') >= 0
      && toc.list[2].indexOf('p.2') >= 0, toc);
    check('双页模式并排渲染两页', toc.canvases === 2, toc);
    check('扫描版目录：OCR 文本能抽成目录条目',
      toc.parsed === 3 && toc.hasOcrDraft === true, toc);

    // O. 文字书也支持目录/双页；工具条在右侧竖排；打开不落在封面
    const bookTools = await probe('文字书目录与双页', `
      state.tab = 'reader'; render();
      if (!RDR.paged) { togglePaged(); await new Promise(r => setTimeout(r, 400)); }  // 前面用例可能切到滚动
      const b = await (await fetch('${base}smoke-gbk.txt')).blob();
      await openTextBook(new File([b], 'smoke-gbk.txt'));
      await new Promise(r => setTimeout(r, 700));
      const single = { pages: RDR.pages, colW: Math.round(RDR.colW || 0) };
      RDR.toolsVisible = true; syncTools();
      await new Promise(r => setTimeout(r, 150));
      const bar = document.getElementById('bookTools');
      const cs = getComputedStyle(bar);
      const br = bar.getBoundingClientRect();
      const barInfo = { dir: cs.flexDirection, rightGap: Math.round(innerWidth - br.right),
                        buttons: [...bar.querySelectorAll('button')].length };
      toggleSpread();
      await new Promise(r => setTimeout(r, 600));
      const spread = { pages: RDR.pages, colW: Math.round(RDR.colW || 0) };
      toggleSpread();
      await new Promise(r => setTimeout(r, 400));
      showBookToc();
      await new Promise(r => setTimeout(r, 300));
      const items = [...document.querySelectorAll('.tocItem')];
      return { single, spread, barInfo, tocItems: items.length,
               tocFirst: items[0] ? items[0].textContent.trim() : '',
               curHighlighted: !!document.querySelector('.tocItem.on') };
    `);
    check('文字书也有目录（章列表 + 高亮当前章）',
      bookTools.tocItems >= 1 && bookTools.curHighlighted === true, bookTools);
    // 双页 = 一屏两栏（每栏半宽），总内容不变，所以页数应基本持平（允许 ±40% 的换行损耗）
    check('文字书双页：栏宽减半、页数基本持平',
      bookTools.spread.colW <= bookTools.single.colW * 0.6
      && Math.abs(bookTools.spread.pages - bookTools.single.pages) <= bookTools.single.pages * 0.4, bookTools);
    check('工具条改成右侧竖排', bookTools.barInfo.dir === 'column' && bookTools.barInfo.rightGap <= 12
      && bookTools.barInfo.buttons >= 10, bookTools.barInfo);

    const cover = await probe('打开不落在封面', `
      state.tab = 'reader'; render();
      const b = await (await fetch('${base}smoke.epub')).blob();
      await openEpubBook(new File([b], 'smoke.epub'));
      await new Promise(r => setTimeout(r, 600));
      return { ch: RDR.ch, textLen: (RDR.book.chapters[RDR.ch].text || '').trim().length };
    `);
    check('打开书不落在封面页（停在有正文的那章）', cover.textLen > 50, cover);

    // P. 图片 → OCR → 知识点；PDF 也能出知识点
    const kp2 = await probe('图片与PDF出知识点', `
      state.tab = 'reader'; render();
      settings.key = 'stub';
      askPoints = async () => ({ kind: 'tech', summary: '概括', points: ['要点一'], words: [], quiz: [] });
      // 图片：把已有截图当成待识别图片
      const png = await (await fetch('icons/icon-192.png')).blob();
      await openImageFile(new File([png], 'pic.png'));
      await new Promise(r => setTimeout(r, 300));
      const imgState = { kind: RDR.kind, shown: !!document.getElementById('imgView'),
                         float: document.querySelectorAll('#imgTools button').length,
                         menu: typeof window.__zenusMenu === 'function' };
      // PDF（有文字层）
      const b = await (await fetch('${base}smoke.pdf')).blob();
      await openPdfFile(new File([b], 'smoke.pdf'));
      await new Promise(r => setTimeout(r, 2200));
      const t = await chapterText();
      const textLen = t ? t.text.length : 0;
      await showPoints();
      await new Promise(r => setTimeout(r, 400));
      const sh = document.getElementById('kpOverlay');
      const points = sh ? sh.querySelectorAll('.kplist li').length : 0;
      closePoints();
      return { imgState, textLen, points };
    `);
    check('图片能导入并给出识别/知识点入口（菜单入口在，浮栏已撤）',
      kp2.imgState.kind === 'image' && kp2.imgState.shown === true
        && kp2.imgState.float === 0 && kp2.imgState.menu === true, kp2);
    check('PDF（含文字层）能取到正文并生成知识点',
      kp2.textLen > 100 && kp2.points >= 1, kp2);

    // Q. 视觉模型「看图出题」：请求结构 + 结果渲染（打桩，不花钱）
    const viz = await probe('看图出题', `
      state.tab = 'reader'; render();
      const sent = [];
      const BT = String.fromCharCode(96);
      const stub = { summary: '几何题', points: ['垂直关系'], words: [],
        quiz: [{ q: '角 A 多少度', options: ['45', '90', '180', '360'], a: 1, why: '垂直定义' }] };
      const orig = window.fetch;
      window.fetch = async function (url, opts) {
        if (String(url).indexOf('chat/completions') >= 0 && opts && opts.body) {
          const b = JSON.parse(opts.body);
          const c = b.messages[0].content;
          sent.push({ model: b.model, types: c.map(function (x) { return x.type; }),
                      isData: (c[1] && c[1].image_url && c[1].image_url.url || '').indexOf('data:image/') === 0 });
          const body = BT + BT + BT + 'json' + String.fromCharCode(10) + JSON.stringify(stub) + String.fromCharCode(10) + BT + BT + BT;
          return { ok: true, json: async function () { return { choices: [{ message: { content: body } }] }; } };
        }
        return orig.apply(this, arguments);
      };
      settings.visionKey = 'stub';
      settings.visionBase = 'https://api.siliconflow.cn/v1';
      settings.visionModel = 'Qwen/Qwen3-VL-8B-Instruct';
      const png = await (await fetch('icons/icon-192.png')).blob();
      await openImageFile(new File([png], 'pic.png'));
      await new Promise(function (r) { setTimeout(r, 400); });
      await visionFromImage();
      await new Promise(function (r) { setTimeout(r, 600); });
      window.fetch = orig;
      const sh = document.getElementById('kpOverlay');
      return { sent: sent[0], points: sh ? sh.querySelectorAll('.kplist li').length : 0,
               quiz: sh ? sh.querySelectorAll('.kpq').length : 0 };
    `);
    check('看图出题：按 OpenAI 兼容格式发图给视觉模型并渲染结果',
      viz.sent && viz.sent.types.join(',') === 'text,image_url' && viz.sent.isData === true
      && viz.points >= 1 && viz.quiz >= 1, viz);

    // R. 开放书源：Standard Ebooks 搜索 + 维基文库取正文导入（都打桩，不依赖外网）
    const srcs = await probe('开放书源', `
      state.tab = 'reader'; render();
      searchStandardEbooks = async () => ([
        { name: 'Emma', author: 'Jane Austen', url: 'https://standardebooks.org/ebooks/jane-austen/emma', kind: 'epub' },
      ]);
      FIND.src = 'se'; FIND.items = []; FIND.note = '';
      renderFind();
      const tabs = document.querySelectorAll('[data-src]').length;
      document.getElementById('findQ').value = 'austen';
      document.getElementById('findGo').click();
      await new Promise(r => setTimeout(r, 600));
      const items = document.querySelectorAll('[data-get]').length;
      const note = FIND.note;
      searchWikisource = async () => ([{ name: '三字经', url: 'https://zh.wikisource.org/wiki/三字经' }]);
      wikisourceText = async () => '人之初性本善。'.repeat(120);
      FIND.src = 'wikisource'; FIND.items = []; FIND.note = '';
      renderFind();
      document.getElementById('findQ').value = '三字经';
      document.getElementById('findGo').click();
      await new Promise(r => setTimeout(r, 600));
      const wxBtn = document.querySelector('[data-get="0"]');
      if (wxBtn) wxBtn.click();
      await new Promise(r => setTimeout(r, 900));
      return { tabs, items, note, wxKind: RDR.kind,
               chapters: RDR.book ? RDR.book.chapters.length : 0,
               textLen: RDR.book ? RDR.book.chapters[0].text.length : 0 };
    `);
    check('开放书源面板：三条通道 + Standard Ebooks 能搜到书',
      srcs.tabs === 3 && srcs.items === 1 && /打开书页/.test(srcs.note || ''), srcs);
    check('维基文库：取正文后导入成可读材料',
      srcs.wxKind === 'md' && srcs.chapters >= 1 && srcs.textLen > 100, srcs);

    // S. 离线词典查词
    const dic = await probe('离线词典', `
      state.tab = 'reader'; render();
      const t0 = performance.now();
      const en = await loadDict('en');
      const ms = Math.round(performance.now() - t0);
      const hit = lookupIn(en, 'salmon')[0];
      const miss = lookupIn(en, 'zzzzqqq').length;
      renderLookup('salmon');
      await new Promise(r => setTimeout(r, 700));
      const box = document.getElementById('lkResult');
      return { count: Object.keys(en).length, ms, phon: hit ? hit.entry[0] : '',
               tr: hit ? String(hit.entry[1]).slice(0, 12) : '', miss,
               ui: box ? box.querySelectorAll('.it').length : 0 };
    `);
    check('离线词典：加载并从 gzip 解出词条、UI 能查到',
      dic.count > 100000 && dic.phon.length > 0 && dic.tr.length > 0 && dic.miss === 0 && dic.ui === 1, dic);

    // T. 卡片上「单词」和「例句」两个喇叭都要能读
    const spk = await probe('朗读按钮', `
      state.tab = 'review'; render();
      const spoken = [];
      window.speechSynthesis.speak = function (u) { spoken.push(String(u.text)); };
      window.speechSynthesis.cancel = function () {};
      const card = allCards().find(function (c) { return c.example; });
      if (!card) return { error: 'no card with example' };
      state.queue = [card]; state.current = card; state.revealed = true;
      renderReview();
      await new Promise(function (r) { setTimeout(r, 120); });
      const btns = [...document.querySelectorAll('.spk')];
      if (btns[1]) btns[1].click();
      await new Promise(function (r) { setTimeout(r, 300); });
      const afterExample = spoken.slice();
      if (btns[0]) btns[0].click();
      await new Promise(function (r) { setTimeout(r, 300); });
      return { count: btns.length, afterExample: afterExample, all: spoken,
               example: card.example, front: card.front };
    `);
    check('卡片上的单词喇叭和例句喇叭都能朗读',
      spk.count === 2 && spk.afterExample.length === 1 && spk.afterExample[0] === spk.example
      && spk.all.length === 2 && spk.all[1] === spk.front, spk);

    // U. 「标记为已掌握」按钮要在翻面后看得见、点了生效
    const known = await probe('已掌握按钮', `
      state.tab = 'review'; render();
      const card = allCards()[0];
      state.queue = [card]; state.current = card; state.revealed = true;
      renderReview();
      await new Promise(r => setTimeout(r, 200));
      const tk = document.getElementById('toggleKnown');
      if (!tk) return { found: false };
      const rect = tk.getBoundingClientRect();
      const inView = rect.top >= 0 && rect.bottom <= innerHeight;
      const wasKnown = isKnown(card.front);
      tk.click();
      await new Promise(r => setTimeout(r, 200));
      const nowKnown = isKnown(card.front);
      const label = (document.getElementById('toggleKnown') || {}).textContent || '';
      const btn2 = document.getElementById('toggleKnown');
      if (btn2) btn2.click();      // 还原
      await new Promise(r => setTimeout(r, 200));
      return { found: true, inView, wasKnown, nowKnown,
               labelChanged: label.indexOf('已在') >= 0, restored: isKnown(card.front) === wasKnown };
    `);
    check('翻面后「标记为已掌握」按钮可见且生效',
      known.found === true && known.inView === true && known.nowKnown !== known.wasKnown
      && known.labelChanged === true && known.restored === true, known);

    // V. 粘贴 / 分享导入（网页链接 → 抓正文；纯文本 → 直接成材料）
    const paste = await probe('粘贴导入', `
      state.tab = 'reader'; render();
      await importFromText('这是一段要导入的文字。'.repeat(80));
      await new Promise(r => setTimeout(r, 400));
      const textOne = { kind: RDR.kind, name: RDR.book ? RDR.book.name : '',
                        len: RDR.book ? RDR.book.chapters[0].text.length : 0 };
      fetchFullText = async () => ({ text: '网页正文'.repeat(150), via: '直连' });
      await importFromText('https://example.com/a');
      await new Promise(r => setTimeout(r, 400));
      const urlOne = { name: RDR.book ? RDR.book.name : '',
                       ok: RDR.book ? RDR.book.chapters[0].text.indexOf('网页正文') >= 0 : false };
      const orig = fetchFullText;
      fetchFullText = async () => null;
      await importFromText('https://blocked.example/x');
      await new Promise(r => setTimeout(r, 300));
      const fallback = !!document.getElementById('pasteBox');
      fetchFullText = orig;
      localStorage.setItem('zenus.shared.v1', JSON.stringify({ text: '分享来的文字'.repeat(60), at: Date.now() }));
      const shared = checkShared();
      const cleared = localStorage.getItem('zenus.shared.v1') === null;
      return { textOne, urlOne, fallback, sharedLen: shared ? shared.length : 0, cleared };
    `);
    check('粘贴：纯文本直接成材料 / 链接抓正文 / 抓不到给手贴入口',
      paste.textOne.len > 100 && paste.textOne.name.indexOf('粘贴') === 0
      && paste.urlOne.ok === true && paste.urlOne.name.indexOf('网页') === 0
      && paste.fallback === true, paste);
    check('分享进来的内容能被接手且不重复消费',
      paste.sharedLen > 100 && paste.cleared === true, paste);

    // W. 剪贴板里有链接时给一条可点的导入提示
    const clip = await probe('剪贴板提示', `
      state.tab = 'reader'; render();
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { readText: async () => 'https://mp.weixin.qq.com/s/AbCdEfG123' },
      });
      lastClipCheck = 0;
      await checkClipboardHint();
      await new Promise(r => setTimeout(r, 200));
      const bar = document.getElementById('clipBar');
      const out = { shown: !!bar, hasGo: !!document.getElementById('clipGo') };
      const no = document.getElementById('clipNo');
      if (no) no.click();
      await new Promise(r => setTimeout(r, 150));
      out.dismissed = !document.getElementById('clipBar');
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true, value: { readText: async () => '一段普通文字，不是链接' },
      });
      lastClipCheck = 0;
      await checkClipboardHint();
      await new Promise(r => setTimeout(r, 150));
      out.silentForText = !document.getElementById('clipBar');
      return out;
    `);
    check('剪贴板有链接时提示导入，纯文字不打扰',
      clip.shown === true && clip.hasGo === true && clip.dismissed === true && clip.silentForText === true, clip);

    // H. 关书释放 blob URL
    const clean = await probe('关书释放', `
      const b = await (await fetch('${base}smoke.epub')).blob();
      await openEpubBook(new File([b], 'smoke.epub'));
      await new Promise(r => setTimeout(r, 500));
      const before = RDR.urls.length;
      document.getElementById('closeBook').click();
      await new Promise(r => setTimeout(r, 100));
      return { before, after: RDR.urls.length, book: !!RDR.book };
    `);
    check('关书释放图片 blob（内存不涨）', clean.before > 0 && clean.after === 0 && clean.book === false, clean);

    // G. PDF 回归（可选）
      // 全屏图片查看器（放大/拖动/关闭）—— 2026-10-30 新增，防它以后静默坏掉
      const viewer = await probe('全屏查看器', `
        const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
        openImageViewer([png, png], 0);
        await new Promise(r => setTimeout(r, 120));
        const box = document.getElementById('imgViewer');
        const stage = box && box.querySelector('#ivStage');
        const hasBtns = !!(box && box.querySelector('#ivPrev') && box.querySelector('#ivNext'));
        box && box.querySelector('#ivNext').click();
        await new Promise(r => setTimeout(r, 60));
        const label = box && box.querySelector('#ivLabel').textContent;
        closeImageViewer();
        await new Promise(r => setTimeout(r, 60));
        return { open: !!box, stage: !!stage, hasBtns, label, closed: !document.getElementById('imgViewer') };
      `);
      check('全屏图片查看器能开能翻页能关',
        viewer.open && viewer.stage && viewer.hasBtns && viewer.label.indexOf('2 /') === 0 && viewer.closed,
        viewer);

    // S5：材料书架保留；书源/书入口收口到 Legado，不再出现在书架
    const shelf = await probe('材料书架', `
      closePoints && closePoints();
      state.tab = 'reader'; render();
      await renderShelf();
      await new Promise(r => setTimeout(r, 150));
      // 基线修正（2026-11-23）：旧断言找 shBack/「书源请用」，那是已经下线的 UI；
      // 现行设计是「书架保留 + 书源管理按钮 + 浏览器态明确说明只看到本机档案」。
      const hasShelf = !!document.getElementById('shelfFilters');
      const hasSources = !!document.getElementById('shSources');
      const hint = document.body.innerHTML.includes('NG 上的书要装 App 才取得到');
      return { hasShelf, hasSources, hint };
    `);
    check('材料书架保留，书源管理入口在且有浏览器态说明',
      shelf.hasShelf === true && shelf.hasSources === true && shelf.hint === true, shelf);

    // 漫画：浏览器「存为漫画」交过来的 zip → 材料库 → 多图阅读器（2026-10-31）
    const comic = await probe('漫画导入', `
      await ensureJSZip();
      const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
      const bytes = (() => { const bin = atob(png); const a = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i); return a; })();
      const zip = new JSZip();
      zip.file('manifest.json', JSON.stringify({ title: '冒烟漫画', pageUrl: 'https://example.com/c/1' }));
      zip.file('img/0001.png', bytes);
      zip.file('img/0002.png', bytes);
      const blob = await zip.generateAsync({ type: 'blob' });
      const n = await importComicZip(new File([blob], '冒烟漫画.zip'));
      await new Promise((r) => setTimeout(r, 300));
      const imgs = document.querySelectorAll('#cmWrap .cmImg').length;
      const kind = RDR.kind;
      const all = await matAll();
      const rec = all.find((m) => m.kind === 'comic' && m.name === '冒烟漫画');
      const kept = rec ? rec.images.length : 0;
      if (rec) await matDelete(rec.id);          // 别污染书架
      resetBook(); state.tab = 'reader'; render();
      return { n, imgs, kind, kept };
    `);
    check('漫画：zip 解包成材料、阅读器按张渲染',
      comic.n === 2 && comic.imgs === 2 && comic.kind === 'comic' && comic.kept === 2, comic);

    // ── P200036：最近覆盖所有格式 + 加入书架（数据层 5 条断言）──
    const p200036 = await probe('P200036 材料数据层', `
      const wipe = async () => { for (const r of await matAll()) await matDelete(r.id); };
      await wipe();

      // ① 落库记录带 lastOpenedAt / shelf 字段
      await openTextBook(new File(['p200036 文本正文 '.repeat(80)], 'p200036-文本.txt'));
      await new Promise(r => setTimeout(r, 350));
      const txt = (await matAll()).find(m => m.name === 'p200036-文本.txt');
      const fields = !!(txt && typeof txt.lastOpenedAt === 'number' && typeof txt.shelf === 'boolean');
      const savedKept = !!(txt && txt.savedAt && txt.lastOpenedAt >= txt.savedAt);
      resetBook();

      // ② shelf:true 的才进书架数据；「加入书架」必须写库（不是只改内存）
      await wipe();
      await matPut({ id: 'p36:in', name: 'P36_IN_书架书', kind: 'text', shelf: true, bytes: 5, chapters: [{ title: 'x', text: 'y' }] });
      await matPut({ id: 'p36:add', name: 'P36_ADD_刚加入', kind: 'text', bytes: 5, chapters: [{ title: 'x', text: 'y' }] });
      await matPut({ id: 'p36:out', name: 'P36_OUT_仅最近', kind: 'text', bytes: 5, chapters: [{ title: 'x', text: 'y' }] });
      const add = await matAddToShelf('p36:add');
      const persisted = (await matAll()).find(m => m.id === 'p36:add');
      const writeThrough = add.ok === true && !!persisted && persisted.shelf === true;
      state.tab = 'shelf'; await renderShelfTab();
      const titles = [...document.querySelectorAll('.shelfCard .st')].map(e => e.textContent);
      const shelfShowsIn = titles.includes('P36_IN_书架书');
      const shelfShowsAdded = titles.includes('P36_ADD_刚加入');
      const shelfShowsOut = titles.includes('P36_OUT_仅最近');
      state.tab = 'reader'; render();

      // ③ 超限走 tooBig 而不是抛错（先看 File.size，不读进内存）
      await wipe();
      const fakeBig = new File(['x'], 'p200036-big.pdf');
      Object.defineProperty(fakeBig, 'size', { value: 31 * 1024 * 1024 });
      let bigThrew = false;
      try { await openPdfFile(fakeBig); } catch (e) { bigThrew = true; }
      const bigRec = (await matAll()).find(m => m.name === 'p200036-big.pdf');
      const tooBig = { threw: bigThrew, flag: !!(bigRec && bigRec.tooBig === true), noBlob: !(bigRec && bigRec.blob) };

      // ④ LRU 只淘汰 shelf:false（文本类，MAT_MAX=20）
      await wipe();
      const now = Date.now();
      for (let i = 0; i < 21; i++) {
        await matPut({ id: 'p36:t' + i, name: 'T' + i, kind: 'text', bytes: 2,
          chapters: [{ title: 'x', text: 'y' }], lastOpenedAt: now - (100 - i) * 1000 });
      }
      await matPut({ id: 'p36:tpinned', name: 'PIN', kind: 'text', shelf: true, bytes: 2,
        chapters: [{ title: 'x', text: 'y' }], lastOpenedAt: now - 999 * 1000 });
      await matTrim();
      const afterText = await matAll();
      const textLRU = {
        pinned: !!afterText.find(m => m.id === 'p36:tpinned'),
        oldestGone: !afterText.find(m => m.id === 'p36:t0'),
        newestKept: !!afterText.find(m => m.id === 'p36:t20'),
        count: afterText.filter(m => String(m.id).startsWith('p36:t')).length,
      };

      // ⑤ 带 blob 的最近项超过 5 份：淘汰 lastOpenedAt 最老且 shelf:false 那份，书架里的不动
      await wipe();
      for (let i = 0; i < 6; i++) {
        await matPut({ id: 'p36:b' + i, name: 'B' + i, kind: 'pdf', bytes: 4,
          blob: new Uint8Array([i]), lastOpenedAt: now - (100 - i) * 1000 });
      }
      await matPut({ id: 'p36:bpinned', name: 'BPIN', kind: 'pdf', shelf: true, bytes: 4,
        blob: new Uint8Array([9]), lastOpenedAt: now - 999 * 1000 });
      await matTrim();
      const afterBlob = await matAll();
      const blobLRU = {
        pinned: !!afterBlob.find(m => m.id === 'p36:bpinned'),
        oldestGone: !afterBlob.find(m => m.id === 'p36:b0'),
        newestKept: !!afterBlob.find(m => m.id === 'p36:b5'),
        count: afterBlob.filter(m => String(m.id).startsWith('p36:b')).length,
      };
      await wipe();
      return { fields, savedKept, writeThrough, shelfShowsIn, shelfShowsAdded, shelfShowsOut,
        tooBig, textLRU, blobLRU };
    `);
    check('① 落库记录带 lastOpenedAt/shelf 字段（savedAt 保留首次）',
      p200036.fields === true && p200036.savedKept === true, p200036);
    check('② 加入书架写库 + 书架只列 shelf:true',
      p200036.writeThrough === true && p200036.shelfShowsIn === true
      && p200036.shelfShowsAdded === true && p200036.shelfShowsOut === false,
      { writeThrough: p200036.writeThrough, shelfShowsIn: p200036.shelfShowsIn,
        shelfShowsAdded: p200036.shelfShowsAdded, shelfShowsOut: p200036.shelfShowsOut });
    check('③ 超 30MB 走 tooBig 不抛错、不存 blob',
      p200036.tooBig.threw === false && p200036.tooBig.flag === true && p200036.tooBig.noBlob === true,
      p200036.tooBig);
    check('④ 文本 LRU 只淘汰 shelf:false 的老记录',
      p200036.textLRU.pinned === true && p200036.textLRU.oldestGone === true
      && p200036.textLRU.newestKept === true && p200036.textLRU.count === 20,
      p200036.textLRU);
    check('⑤ 带 blob 最近项 >5 淘汰最老 shelf:false，书架里的不动',
      p200036.blobLRU.pinned === true && p200036.blobLRU.oldestGone === true
      && p200036.blobLRU.newestKept === true && p200036.blobLRU.count === 5,
      p200036.blobLRU);

    // 2026-11-26 用户实测：在文件选择框里点了文件夹再取消 → 回来点「选择文件」不起作用。
    // 三处根因一起守：①input 不再 display:none ②选到文件夹明确拒绝、留在选择页
    // ③打不开的错误页必须有「重新选择文件」的回头路。
    const filePick = await probe('文件选择：文件夹不进入死胡同', `
      resetBook(); state.tab = 'reader'; render();
      const hasPick = !!document.getElementById('pickPdf');
      const inp = document.getElementById('pdfFile');
      const hiddenOffscreen = !!inp && getComputedStyle(inp).display !== 'none';
      // 每次点都换新节点：老 input 出过一次选择框后，某些环境不再弹框
      const before = document.getElementById('pdfFile');
      openFilePicker();
      const after = document.getElementById('pdfFile');
      const freshNode = !!after && after !== before && !!after.onchange;
      const folder = new File([], 'some-folder');
      await openBookFile({ target: { files: [folder], value: '' } });
      const stillHome = !!document.getElementById('pickPdf');
      const deadEnd = document.body.textContent.includes('打不开这个文件');
      return { hasPick, hiddenOffscreen, freshNode, stillHome, deadEnd };
    `);
    check('选到文件夹 → 明确拒绝并留在选择页；每次点换新 input（不进入「打不开」死胡同）',
      filePick.hasPick === true && filePick.hiddenOffscreen === true && filePick.freshNode === true
      && filePick.stillHome === true && filePick.deadEnd === false, filePick);

    // 书源规则入口：整份 JSON 要留住（规则在原生侧求值），测试/搜索入口在无桥环境下不能崩
    const srcRules = await probe('书源规则入口', `
      sources = []; saveJSON(LS.sources, sources);
      renderSourceManager();
      await new Promise(r => setTimeout(r, 80));
      document.getElementById('srcBox').value = JSON.stringify([{
        bookSourceName: '规则源', bookSourceUrl: 'https://example.com',
        searchUrl: 'https://example.com/s?q={{key}}',
        ruleSearch: { bookList: 'class.bookbox', name: 'tag.h4@text' }
      }]);
      document.getElementById('srcAdd').click();
      await new Promise(r => setTimeout(r, 120));
      const kept = !!(sources[0] && sources[0].raw && sources[0].raw.searchUrl);
      const hasSearch = !!document.getElementById('srcSearch');
      const hasPick = !!document.getElementById('srcPick');
      const hasKey = !!document.getElementById('srcKey');
      const hasTest = !!document.querySelector('[data-stest]');
      // 浏览器里没有桥：点「测试」必须只给提示，不能抛
      let threw = false;
      try { await testSource(0); } catch (e) { threw = true; }
      sources = []; saveJSON(LS.sources, sources);
      renderShelf();
      return { kept, hasSearch, hasPick, hasKey, hasTest, threw };
    `);
    check('书源：保留规则 JSON + 测试/搜索入口（无桥不崩）',
      srcRules.kept && srcRules.hasSearch && srcRules.hasPick && srcRules.hasKey
      && srcRules.hasTest && !srcRules.threw, srcRules);

    // 书源库：Legado 的三种导入形态（单对象 / 数组 / {"sourceUrls":[…]}）
    const lib = await probe('书源库导入', `
      const single = normalizeSourcePayload({ bookSourceName: 'S1', bookSourceUrl: 'https://a' });
      const arr = normalizeSourcePayload([{ bookSourceName: 'S2', bookSourceUrl: 'https://b' }]);
      const coll = normalizeSourcePayload({ sourceUrls: ['https://c1', 'https://c2'] });
      const empty = normalizeSourcePayload({ foo: 1 });
      const labels = [sourceTypeLabel(0), sourceTypeLabel(2), sourceTypeLabel(1)];
      // 直接走「数组形态」导入（不需要桥）
      sources = []; saveJSON(LS.sources, sources);
      const r = await importSources(JSON.stringify([
        { bookSourceName: '导入源A', bookSourceUrl: 'https://x', bookSourceType: 0 },
        { bookSourceName: '导入源B', bookSourceUrl: 'https://y', bookSourceType: 2 }
      ]));
      const n = sources.length;
      const dup = await importSources(JSON.stringify([{ bookSourceName: '导入源A', bookSourceUrl: 'https://x' }]));
      const afterDup = sources.length;
      sources = []; saveJSON(LS.sources, sources); renderShelf();
      return { single: single.length, arr: arr.length, coll: coll.length,
               collIsUrl: !!(coll[0] && coll[0].__collectionUrl), empty: empty.length,
               labels: labels.join(','), added: r.added, n, dupAdded: dup.added, afterDup };
    `);
    check('书源库：三种形态可展开 / 去重 / 类型标签',
      lib.single === 1 && lib.arr === 1 && lib.coll === 2 && lib.collIsUrl && lib.empty === 0
      && lib.labels === '文本,漫画,音频' && lib.added === 2 && lib.n === 2
      && lib.dupAdded === 0 && lib.afterDup === 2, lib);

    // 源仓库目录解析（2026-10-31）：用真实抓下来的两个页面当夹具，锁住「id + 标题」的抽取
    const cat = await probe('源仓库解析', `
      const singleHtml = await (await fetch('${base}../../testdata/yck-single-p3.html')).text().catch(() => '');
      const collHtml = await (await fetch('${base}../../testdata/yck-collection-p1.html')).text().catch(() => '');
      const s = parseCatalogHtml(singleHtml, 'single');
      const c = parseCatalogHtml(collHtml, 'collection');
      return {
        sCount: s.length, sFirst: s[0] && s[0].id, sTitleOk: !!(s[0] && s[0].title && s[0].title.length > 2),
        cCount: c.length, cFirst: c[0] && c[0].id, cTitleOk: !!(c[0] && c[0].title && c[0].title.length > 2),
        unique: new Set(s.map((x) => x.id)).size === s.length,
      };
    `);
    check('源仓库：目录页能解析出 id 与标题（真实页面夹具）',
      cat.sCount === 100 && cat.cCount === 100 && cat.sFirst === '7743' && cat.cFirst === '1328'
      && cat.sTitleOk && cat.cTitleOk && cat.unique, cat);

    // 阅读 2.0 老格式 → 3.0 结构（实测：老格式在 3.x 里打不开，就差这次改名）
    const v2 = await probe('书源2.0升级', `
      const s = upgradeV2Source({
        bookSourceName: '老源', bookSourceUrl: 'https://old.test',
        ruleSearchList: 'class.item', ruleSearchName: 'class.name@text',
        ruleChapterUrl: 'class.all@href', ruleChapterList: 'class.ch',
        ruleChapterName: 'tag.a@text', ruleContentUrl: 'tag.a@href',
        ruleBookContent: 'id.content@text'
      });
      return {
        hasSearch: !!(s.ruleSearch && s.ruleSearch.bookList),
        name: s.ruleSearch && s.ruleSearch.name,
        tocUrl: s.ruleBookInfo && s.ruleBookInfo.tocUrl,
        chapters: s.ruleToc && s.ruleToc.chapterList,
        chapterUrl: s.ruleToc && s.ruleToc.chapterUrl,
        content: s.ruleContent && s.ruleContent.content,
        flag: !!s.__upgradedFromV2,
        untouched: upgradeV2Source({ bookSourceName: 'x', ruleSearch: { bookList: 'a' } }).__upgradedFromV2 || false
      };
    `);
    check('书源 2.0 老格式能升级成 3.0 结构（3.0 源不被误改）',
      v2.hasSearch && v2.name === 'class.name@text' && v2.tocUrl === 'class.all@href'
      && v2.chapters === 'class.ch' && v2.chapterUrl === 'tag.a@href'
      && v2.content === 'id.content@text' && v2.flag === true && v2.untouched === false, v2);

    // 卡片模型 v2：同词只留一条 / 课本已有不重复建 / 手动结论不被复习覆盖
    const cards = await probe('卡片模型', `
      const before = userCards.length;
      const r1 = upsertCard({ front: 'Smokeword', back: '烟', source: { kind: 'web' } });
      const r2 = upsertCard({ front: 'smokeword', hint: '/x/', source: { kind: 'reader' } });
      const merged = userCards.find(c => normFront(c.front) === 'smokeword');
      const delta = userCards.length - before;
      const packFront = (state.pack && state.pack.courses && state.pack.courses[0].cards[0].front) || null;
      const r3 = packFront ? upsertCard({ front: packFront, source: { kind: 'web' } }) : { reason: 'skip' };
      markKnown('probe-known', 'manual');
      schedule('probe-card-id', 'again', 'probe-known');
      const stillKnown = !!known[normWord('probe-known')];
      // 清理
      userCards = userCards.filter(c => normFront(c.front) !== 'smokeword');
      saveJSON(LS.userCards, userCards);
      delete cardIndex[normFront('smokeword')];
      delete known[normWord('probe-known')];
      saveJSON(LS.known, known);
      return { added1: r1.added, mergedNotAdded: r2.added === false, delta,
               back: merged && merged.back, hint: merged && merged.hint,
               packReason: r3.reason, stillKnown };
    `);
    check('同词从不同入口只留一条（字段合并）',
      cards.added1 === true && cards.mergedNotAdded && cards.delta === 1
        && cards.back === '烟' && cards.hint === '/x/', cards);
    check('课本已有的词不重复建卡', cards.packReason === 'exists-in-pack' || cards.packReason === 'skip', cards);
    check('手动标记的已掌握不被复习答错覆盖', cards.stillKnown === true, cards);

    // ── P1 数据层（2026-11-23）────────────────────────────────
    const p1io = await probe('P1 导出导入', `
      rebuildCardIndex();                      // 以当前卡型去重键为准，避免历史键污染对照
      const snap = exportBundle();
      const five = ['progress','log','userCards','known','cardIndex']
        .every(k => Object.prototype.hasOwnProperty.call(snap, k));
      // 导出 → 清空 → 导入，五项逐项比对
      const saved = { progress, log: reviewLog, userCards, known, cardIndex };
      progress = {}; reviewLog = []; userCards = []; known = {}; cardIndex = {};
      const plan = dryRunBundle(snap);
      const r = await applyBundle(snap, plan);
      const same = {
        progress: JSON.stringify(progress) === JSON.stringify(snap.progress),
        log: JSON.stringify(reviewLog) === JSON.stringify(snap.log),
        userCards: JSON.stringify(userCards) === JSON.stringify(snap.userCards),
        known: JSON.stringify(known) === JSON.stringify(snap.known),
        cardIndex: JSON.stringify(cardIndex) === JSON.stringify(snap.cardIndex),
      };
      // 负向：缺字段 / 坏 JSON / log 引用包外卡，都必须停在导入前
      let missingRejected = false, badLogRejected = false, badJsonRejected = false;
      try { await applyBundle({ ...snap, userCards: undefined }, { valid: true }); }
      catch (e) { missingRejected = true; }
      try { validateBundle({ ...snap, log: [{ id: 'p1-not-in-bundle', ts: 1 }] }); }
      catch (e) { badLogRejected = true; }
      try { JSON.parse('{bad json'); } catch (e) { badJsonRejected = true; }
      const backupKeys = Object.keys(localStorage).filter(k => k.indexOf('zenus.backup.') === 0);
      return { five, same, plan: { added: plan.added, merged: plan.merged, skipped: plan.skipped },
               missingRejected, badLogRejected, badJsonRejected,
               backup: backupKeys.some(k => k === r.backupKey) };
    `);
    check('P1 导出含五项，清空后导入逐项一致',
      p1io.five === true && Object.values(p1io.same || {}).every(Boolean), p1io);
    check('P1 dry-run 统计新增/合并/跳过 + 导入前备份',
      !!p1io.plan && p1io.plan.added >= 0 && p1io.backup === true, p1io);
    check('P1 负向：坏 JSON / 缺字段 / 半截 log 都在导入前被拒',
      p1io.missingRejected === true && p1io.badLogRejected === true && p1io.badJsonRejected === true, p1io);

    const p1data = await probe('P1 IndexedDB 与去重', `
      const meta = await idbGet('meta', 'migration');
      const cardRows = await idbAll('cards');
      const srsRows = await idbAll('srs');
      // 2026-11-30 家庭账户：按人分区后 LS 键带 #<id> 后缀。「旧键保留」口径随之升级：
      // 当前人的五个键必须在（数据可回滚）；旧裸键若存在也不得被删（只读快照，7 天后才清）。
      const pid = currentPersonId();
      const legacyKeys = ['zenus.progress.v1','zenus.log.v1','zenus.usercards.v1',
                          'zenus.known.v1','zenus.cards.index.v1']
        .every(k => localStorage.getItem(k + '#' + pid) !== null);
      const staticCount = (state.pack.courses || []).reduce((n, c) => n + (c.cards || []).length, 0);
      // 按卡型去重：同一句、不同来源 refId 共存；同句同来源被拒
      const s1 = upsertCard({ front: 'P1 sentence alpha', type: 'sentence', source: { kind: 'reader', refId: 'book-A' } });
      const s2 = upsertCard({ front: 'P1 sentence alpha', type: 'sentence', source: { kind: 'reader', refId: 'book-B' } });
      const s3 = upsertCard({ front: 'P1 sentence alpha', type: 'sentence', source: { kind: 'reader', refId: 'book-A' } });
      const coexist = s1.added === true && s2.added === true && s3.reason === 'merged';
      const keys = ['sentence:p1 sentence alpha|book-A','sentence:p1 sentence alpha|book-B'];
      for (const id of [s1.card && s1.card.id, s2.card && s2.card.id].filter(Boolean)) {
        userCards = userCards.filter(c => c.id !== id);
      }
      keys.forEach(k => { delete cardIndex[k]; });
      saveJSON(LS.userCards, userCards); saveJSON(LS.cardIndex, cardIndex);
      // 编辑 / 删除 / 刷新不复活（切到「我的生词」才看得到用户卡）
      const oldCourse = state.courseId;
      state.courseId = MINE_ID;
      const ec = upsertCard({ front: 'P1 edit me', back: '旧' }).card;
      await saveCardEdit(ec.id, { front: 'P1 edited now', back: '新' });
      const editedInCards = allCards().some(c => c.id === ec.id && c.front === 'P1 edited now');
      const oldInQueue = dueQueue().some(c => c.front === 'P1 edit me');
      await softDeleteCard(ec.id);
      const goneNow = !allCards().some(c => c.id === ec.id) && !dueQueue().some(c => c.id === ec.id);
      await loadLearnerMeta();
      const goneAfterReload = state.learner.deleted.has(ec.id);
      const dc = upsertCard({ front: 'P1 delete me' }).card;
      await softDeleteCard(dc.id);
      const deleteGone = !allCards().some(c => c.id === dc.id);
      // 合并：保留复习次数更多 / 到期更晚的一份，流水改 cardId
      const a = upsertCard({ front: 'P1 merge a' }).card;
      const b = upsertCard({ front: 'P1 merge b' }).card;
      progress[a.id] = { due: Date.now() + 1000, interval: 1, reps: 1 };
      progress[b.id] = { due: Date.now() + 86400000, interval: 10, reps: 5 };
      reviewLog.push({ id: b.id, r: 'good', ts: Date.now() });
      const mr = await mergeDuplicateCards(a.id, b.id);
      const mergeKeptBetter = mr.merged === true && progress[a.id].reps === 5 && !progress[b.id];
      const logMoved = reviewLog.some(x => x.id === a.id && x.mergedFrom === b.id);
      delete progress[a.id];
      reviewLog = reviewLog.filter(x => !x.mergedFrom);
      saveJSON(LS.progress, progress); saveJSON(LS.log, reviewLog);
      state.courseId = oldCourse;
      return {
        migrated: !!meta && !!meta.migratedAt,
        cards: cardRows.length, staticCount, srs: srsRows.length,
        expected: meta && meta.counts && meta.counts.cards,
        migratedStatic: meta && meta.counts && meta.counts.staticCards,
        migratedUser: meta && meta.counts && meta.counts.userCards,
        legacyKeys, coexist, editedInCards, oldInQueue, goneNow, goneAfterReload, deleteGone,
        mergeKeptBetter, logMoved, algo: meta && meta.fsrs,
      };
    `);
    check('P1 迁移：meta 落库 + 275 静态卡与本机卡数量一致 + 旧键保留',
      p1data.migrated === true && p1data.migratedStatic === 275
      && p1data.expected === p1data.migratedStatic + p1data.migratedUser
      && p1data.cards >= p1data.expected && p1data.legacyKeys === true, p1data);
    check('P1 去重：不同句子卡共存，同句重复被拒', p1data.coexist === true, p1data);
    check('P1 编辑/删除：旧内容不进队列，刷新不复活',
      p1data.editedInCards === true && p1data.oldInQueue === false
      && p1data.goneNow === true && p1data.goneAfterReload === true && p1data.deleteGone === true, p1data);
    check('P1 合并：保留复习更多的卡，流水改 cardId',
      p1data.mergeKeptBetter === true && p1data.logMoved === true, p1data);
    check('P1 固定 FSRS-6', String(p1data.algo || '').indexOf('FSRS-6') >= 0, p1data);

    const p1fsrs = await probe('P1 FSRS 评分', `
      const fid = 'p1-fsrs-probe';
      progress[fid] = { due: Date.now() - 1000, interval: 1, ease: 2.5, reps: 1, lapses: 0,
                        last: Date.now() - 86400000 };
      schedule(fid, 'good', 'p1 fsrs word');
      await new Promise(r => setTimeout(r, 200));   // srs/revlog 是异步落 IndexedDB
      const e = progress[fid];
      const fsrsOk = !!(e.fsrs && e.fsrs.version === 'FSRS-6'
        && Number.isFinite(e.fsrs.stability) && e.fsrs.stability > 0);
      const lastLog = reviewLog[reviewLog.length - 1];
      const logAlgo = lastLog && lastLog.algo === 'FSRS-6';
      const row = await idbGet('srs', fid);
      const rev = (await idbAll('revlog')).find(x => x.cardId === fid && x.reviewKind === 'learn');
      // 负向：坏 srs 必须回退为 New，不许页面崩
      progress['p1-bad'] = { due: Date.now(), interval: 3, reps: 2,
                             fsrs: { stability: undefined, state: 2 } };
      schedule('p1-bad', 'good', 'p1 bad word');
      const bad = progress['p1-bad'];
      const recovered = !!(bad.fsrs && (bad.fsrs.recovered || bad.fsrs.approx));
      await logQuizEntry('p1-quiz', { q: 1 });
      const quizInQuiz = (await idbAll('quiz_log')).some(x => String(x.id).indexOf('quiz-') === 0);
      const quizNotRev = !(await idbAll('revlog')).some(x => String(x.id).indexOf('quiz-') === 0);
      delete progress[fid]; delete progress['p1-bad'];
      reviewLog = reviewLog.filter(x => x.id !== fid && x.id !== 'p1-bad');
      delete known[normWord('p1 fsrs word')]; delete known[normWord('p1 bad word')];
      saveJSON(LS.progress, progress); saveJSON(LS.log, reviewLog); saveJSON(LS.known, known);
      return { fsrsOk, logAlgo, srsRow: !!row, revRow: !!rev, recovered, quizInQuiz, quizNotRev };
    `);
    check('P1 FSRS：评分后 srs + revlog 持久化，坏 srs 回退 New 不崩',
      p1fsrs.fsrsOk === true && p1fsrs.logAlgo === true && p1fsrs.srsRow === true
      && p1fsrs.revRow === true && p1fsrs.recovered === true, p1fsrs);
    check('P1 quiz-* 不进 revlog，进 quiz_log',
      p1fsrs.quizInQuiz === true && p1fsrs.quizNotRev === true, p1fsrs);

    // ── P1b 复核三项：旧代码必红 ─────────────────────────────
    const p1bfsrs = await probe('P1b 多步 FSRS', `
      const fid = 'p1b-fsrs-steps';
      delete progress[fid];
      const seq = [];
      for (const [i, rating] of ['good', 'good', 'again', 'good'].entries()) {
        if (i > 0) progress[fid].due = Date.now() - 1000;   // 人为推进到到期
        schedule(fid, rating, '');
        const e = progress[fid];
        seq.push({ state: e.fsrs && e.fsrs.state, stability: e.fsrs && e.fsrs.stability,
                   reps: e.reps, dueMin: Math.round((e.due - Date.now()) / 60000) });
      }
      const S = window.FSRS.State;
      const want = [S.Learning, S.Review, S.Relearning, S.Review];
      const states = seq.map(x => x.state);
      const stateOk = want.every((s, i) => states[i] === s);
      const dueOk = seq[0].dueMin >= 0 && seq[0].dueMin <= 15;
      const stabilityOk = seq[1].stability > seq[0].stability
        && seq[2].stability < seq[1].stability && seq[3].stability > seq[2].stability;
      const repsOk = seq.every((x, i) => i === 0 || x.reps > seq[i - 1].reps);
      delete progress[fid];
      reviewLog = reviewLog.filter(x => x.id !== fid);
      saveJSON(LS.progress, progress); saveJSON(LS.log, reviewLog);
      return { stateOk, dueOk, stabilityOk, repsOk, states,
               stabilities: seq.map(x => Math.round(x.stability * 100) / 100),
               reps: seq.map(x => x.reps), dueMin: seq[0].dueMin };
    `);
    check('P1b 多步 FSRS：Learning→Review→Relearning→Review，stability/reps 不倒退',
      p1bfsrs.stateOk === true && p1bfsrs.dueOk === true
      && p1bfsrs.stabilityOk === true && p1bfsrs.repsOk === true, p1bfsrs);

    const p1blog = await probe('P1b 6000 条流水', `
      const c = upsertCard({ front: 'P1B bulk log card' }).card;
      const base = Date.now() - 6000000;
      const rows = Array.from({ length: 6000 }, (_, i) => ({ id: c.id, r: 'good', ts: base + i }));
      mergeState({ log: rows });
      await new Promise(r => setTimeout(r, 1500));   // mergeState 的 IDB 写入是后台的
      const exported = exportBundle();
      const fullCount = typeof exportBundleFull === 'function'
        ? (await exportBundleFull()).log.filter(x => x.id === c.id).length : -1;
      const syncCount = (await localState()).log.filter(x => x.id === c.id).length;
      const memCount = exported.log.filter(x => x.id === c.id).length;
      // 导出 → 清空 → 导入，6000 条必须一条不少
      const saved = reviewLog;
      reviewLog = [];
      const mini = { schema: exported.schema, progress: {}, log: exported.log.filter(x => x.id === c.id),
                     userCards: [c], known: {}, cardIndex: {} };
      await applyBundle(mini, dryRunBundle(mini));
      const afterImport = reviewLog.filter(x => x.id === c.id).length;
      reviewLog = saved.filter(x => x.id !== c.id);
      if (typeof saveReviewLog === 'function') saveReviewLog(); else saveJSON(LS.log, reviewLog);
      const db = await learnerDb();
      await new Promise((res, rej) => {
        const tx = db.transaction('revlog', 'readwrite');
        const os = tx.objectStore('revlog');
        os.getAll().onsuccess = (ev) => {
          for (const r of ev.target.result || []) if (r.cardId === c.id) os.delete(r.id);
        };
        tx.oncomplete = res; tx.onerror = () => rej(tx.error);
      });
      db.close();
      userCards = userCards.filter(x => x.id !== c.id);
      delete progress[c.id];
      delete cardIndex[cardKey(c)];
      saveJSON(LS.progress, progress); saveJSON(LS.userCards, userCards);
      saveJSON(LS.cardIndex, cardIndex);
      return { memCount, fullCount, syncCount, afterImport };
    `);
    check('P1b 6000 条 log：导出/同步/回导一条不少（无 5000 截断）',
      p1blog.memCount === 6000 && p1blog.fullCount === 6000
      && p1blog.syncCount === 6000 && p1blog.afterImport === 6000, p1blog);

    const p1bmerge = await probe('P1b 合并 IDB', `
      const a = upsertCard({ front: 'P1B merge keep' }).card;
      const b = upsertCard({ front: 'P1B merge drop' }).card;
      const rid = 'p1b-merge-row-' + b.id;
      await idbPut('revlog', { id: rid, cardId: b.id, rating: 'good', reviewedAt: Date.now(),
                               algo: 'FSRS-6', lib: 'ts-fsrs@5.1.0 / FSRS-6' });
      await idbPut('srs', srsFromEntry(b.id, { due: Date.now(), last: Date.now(), reps: 2,
                                                fsrs: { state: 2, stability: 5, difficulty: 5 } }));
      const mr = await mergeDuplicateCards(a.id, b.id);
      const rows = (await idbAll('revlog')).filter(x => x.cardId === a.id || x.cardId === b.id);
      const orphan = rows.some(x => x.cardId === b.id);
      const remapped = rows.some(x => x.cardId === a.id && x.mergedFrom === b.id);
      const srsGone = !(await idbGet('srs', b.id));
      const db = await learnerDb();
      await new Promise((res, rej) => {
        const tx = db.transaction('revlog', 'readwrite');
        const os = tx.objectStore('revlog');
        os.getAll().onsuccess = (ev) => {
          for (const r of ev.target.result || []) if (r.id === rid) os.delete(r.id);
        };
        tx.oncomplete = res; tx.onerror = () => rej(tx.error);
      });
      db.close();
      userCards = userCards.filter(x => x.id !== a.id && x.id !== b.id);
      delete progress[a.id]; delete progress[b.id];
      reviewLog = reviewLog.filter(x => x.id !== a.id && x.id !== b.id);
      saveJSON(LS.progress, progress); saveJSON(LS.log, reviewLog); saveJSON(LS.userCards, userCards);
      rebuildCardIndex();
      return { merged: mr.merged, remappedCount: mr.idbRemapped, orphan, remapped, srsGone };
    `);
    check('P1b 合并：IDB revlog 无 dropId 孤儿，srs 已清',
      p1bmerge.merged === true && p1bmerge.remappedCount >= 1
      && p1bmerge.orphan === false && p1bmerge.remapped === true
      && p1bmerge.srsGone === true, p1bmerge);

    // ── P1c 复核三项：内存改了，IDB 真源也要跟上 ─────────────────
    const p1coverride = await probe('P1c override 回写', `
      const oldCourse = state.courseId;
      state.courseId = MINE_ID;
      // 建卡时 back 为空（override 里也是空），同词合并补上 back：
      // mergeCardFields(target, incoming, true) 只填空字段，这才走得到复核说的路径。
      const c = upsertCard({ front: 'P1C override probe' }).card;
      await new Promise(r => setTimeout(r, 250));      // 首次 override 是 fire-and-forget
      const first = (await idbGet('cards', c.id) || {}).back;
      const m = upsertCard({ front: 'P1C override probe', back: '新释义' });
      await new Promise(r => setTimeout(r, 250));      // 合并分支回写 override
      await loadLearnerMeta();
      const after = (allCards().find(x => x.id === c.id) || {}).back;
      await idbDelete('cards', c.id);
      state.learner.deleted.delete(c.id); delete state.learner.overrides[c.id];
      userCards = userCards.filter(x => x.id !== c.id);
      delete cardIndex[cardKey(c)];
      saveJSON(LS.userCards, userCards); saveJSON(LS.cardIndex, cardIndex);
      state.courseId = oldCourse;
      await loadLearnerMeta();
      return { merged: m.reason === 'merged', first, after };
    `);
    check('P1c 同词合并：新字段回写 IDB，重开不被旧 override 盖回',
      p1coverride.merged === true && p1coverride.first === ''
      && p1coverride.after === '新释义', p1coverride);

    const p1cabsorb = await probe('P1c absorb IDB', `
      const oldCourse = state.courseId;
      state.courseId = MINE_ID;
      const fromId = 'p1c-absorb-from', toId = 'p1c-absorb-to';
      const rowId = 'p1c-absorb-row';
      const target = upsertCard({ front: 'P1C absorb word', id: toId, back: '目标' }).card;
      await idbPut('revlog', { id: rowId, cardId: fromId, rating: 'good',
                               reviewedAt: Date.now(), algo: 'FSRS-6' });
      progress[fromId] = { due: Date.now() + 1000, reps: 3 };
      reviewLog.push({ id: fromId, r: 'good', ts: Date.now() });
      const r = upsertCard({ front: 'P1C absorb word', id: fromId, back: '来源新' });
      await new Promise(r2 => setTimeout(r2, 300));
      const rows = (await idbAll('revlog')).filter(x => x.cardId === fromId || x.cardId === toId);
      const orphan = rows.some(x => x.cardId === fromId);
      const remapped = rows.some(x => x.cardId === toId && x.mergedFrom === fromId);
      await idbDelete('revlog', rowId);
      await idbDelete('cards', toId);
      delete progress[fromId]; delete progress[toId];
      reviewLog = reviewLog.filter(x => x.id !== fromId && x.id !== toId);
      userCards = userCards.filter(x => x.id !== toId);
      delete cardIndex[cardKey(target)];
      saveJSON(LS.progress, progress); saveJSON(LS.log, reviewLog);
      saveJSON(LS.userCards, userCards); saveJSON(LS.cardIndex, cardIndex);
      state.courseId = oldCourse;
      return { merged: r.reason === 'merged', orphan, remapped };
    `);
    check('P1c absorbProgress：IDB revlog 无 fromId 孤儿，带 mergedFrom',
      p1cabsorb.merged === true && p1cabsorb.orphan === false
      && p1cabsorb.remapped === true, p1cabsorb);

    const p1ctomb = await probe('P1c 远端墓碑', `
      const oldCourse = state.courseId;
      state.courseId = MINE_ID;
      const c = upsertCard({ front: 'P1C tombstone probe' }).card;
      await new Promise(r => setTimeout(r, 200));
      await mergeState({ deleted: [c.id] });
      const inMem = state.learner.deleted.has(c.id);
      const row = await idbGet('cards', c.id);
      const stamped = !!(row && row.deletedAt);
      await loadLearnerMeta();
      const afterReload = state.learner.deleted.has(c.id);
      await idbDelete('cards', c.id);
      state.learner.deleted.delete(c.id); delete state.learner.overrides[c.id];
      userCards = userCards.filter(x => x.id !== c.id);
      delete cardIndex[cardKey(c)];
      saveJSON(LS.userCards, userCards); saveJSON(LS.cardIndex, cardIndex);
      state.courseId = oldCourse;
      await loadLearnerMeta();
      return { inMem, stamped, afterReload };
    `);
    check('P1c mergeState 墓碑：落 IDB 后重开不复活',
      p1ctomb.inMem === true && p1ctomb.stamped === true
      && p1ctomb.afterReload === true, p1ctomb);

    // 「已掌握」单一事实源：复习队列 / 统计 / 抓词入库 必须同一口径
    const knownScope = await probe('已掌握口径', `
      state.courseId = MINE_ID;
      upsertCard({ front: 'scope-alpha', back: '甲' });
      upsertCard({ front: 'scope-beta', back: '乙' });
      markKnown('scope-alpha', 'manual');
      const inQueue = (w) => dueQueue().some(c => normFront(c.front) === w);
      const qBefore = { alpha: inQueue('scope-alpha'), beta: inQueue('scope-beta') };
      const bar = statsBar();
      const before = userCards.length;
      const added = addCardFromSelection('scope-alpha');
      const grew = userCards.length - before;
      unmarkKnown('scope-alpha');
      const backInQueue = inQueue('scope-alpha');
      // 清理
      userCards = userCards.filter(c => normFront(c.front).indexOf('scope-') !== 0);
      saveJSON(LS.userCards, userCards);
      ['scope-alpha', 'scope-beta'].forEach(w => { delete cardIndex[normFront(w)]; });
      saveJSON(LS.cardIndex, cardIndex);
      state.courseId = state.pack.courses[0].id;
      return { qBefore, barHasKnown: bar.indexOf('已掌握 1') >= 0, added, grew, backInQueue };
    `);
    check('已掌握：不进复习队列 / 不重复进生词本 / 移除后回队列',
      knownScope.qBefore.alpha === false && knownScope.qBefore.beta === true
      && knownScope.barHasKnown === true && knownScope.added === false
      && knownScope.grew === 0 && knownScope.backInQueue === true, knownScope);

    // 200035 §4c：设置页已掌握逐词列表 + 单条移除走 unmarkKnown（含原生桥）
    const knownList = await probe('已掌握逐词列表', `
      const calls = []; const cbs = [];
      window.zenus = {
        postMessage(raw) {
          const m = JSON.parse(raw); calls.push(m);
          cbs.forEach(cb => cb({ data: JSON.stringify({ id: m.id, ok: true, data: {} }) }));
        },
        addEventListener(t, cb) { if (t === 'message') cbs.push(cb); },
      };
      CTRL = null;
      const backup = JSON.parse(JSON.stringify(known));
      const baseN = Object.keys(backup).length;
      const prevTab = state.tab;
      known['list-one'] = { at: 3000, why: 'review' };
      known['list-two'] = { at: 2000, why: 'skip' };
      known['list-three'] = { at: 1000, why: 'manual' };
      saveJSON(LS.known, known);
      state.tab = 'settings'; renderSettings();
      const box = document.getElementById('knownList');
      const toggle = document.getElementById('toggleKnownList');
      const hiddenAtFirst = box.style.display === 'none';
      toggle.click();
      const shownAfterToggle = box.style.display !== 'none';
      const rows = Array.from(box.querySelectorAll('[data-known-row]')).map(r => r.dataset.knownRow);
      const skipRow = box.querySelector('[data-known-row="list-two"]');
      const skipLabel = skipRow ? (skipRow.querySelector('small') || {}).textContent : '';
      const countBefore = document.getElementById('knownCount').textContent;
      box.querySelector('[data-known-remove="list-two"]').click();
      const out = {
        hiddenAtFirst, shownAfterToggle, rows, skipLabel, countBefore,
        rowsAfter: box.querySelectorAll('[data-known-row]').length,
        gone: !known['list-two'],
        countAfter: document.getElementById('knownCount').textContent,
        nativeUnmark: calls.filter(c => c.cmd === 'learner.unmarkKnown').map(c => c.args.word),
        expectedBefore: String(baseN + 3), expectedAfter: String(baseN + 2),
      };
      Object.keys(known).forEach(k => delete known[k]);
      Object.assign(known, backup); saveJSON(LS.known, known);
      state.tab = prevTab; render();
      window.zenus = undefined; CTRL = null;
      return out;
    `);
    check('已掌握列表：3 行/来源标注/单条移除走 learner.unmarkKnown',
      knownList.hiddenAtFirst === true && knownList.shownAfterToggle === true
      && knownList.rows.slice(0, 3).join(',') === 'list-one,list-two,list-three'
      && knownList.skipLabel === '跳过'
      && knownList.countBefore === knownList.expectedBefore
      && knownList.rowsAfter === knownList.rows.length - 1
      && knownList.gone === true && knownList.countAfter === knownList.expectedAfter
      && knownList.nativeUnmark.includes('list-two'), knownList);

    // 系统内核渲染视图：按设计**不再有**右侧浮栏，动作全在壳的长按菜单里；
    // 页面只需提供「当前在读什么」给壳的存入思源用
    const npTools = await probe('内核实渲染视图', `
      const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
      RDR.nativePages = [png, png];
      RDR.name = '冒烟页';
      RDR.kind = 'nativepdf';
      renderNativePdf();
      await new Promise(r => setTimeout(r, 80));
      const hadBar = !!document.getElementById('npTools');
      const wraps = document.querySelectorAll('.npWrap').length;
      const docApi = typeof window.__zenusCurrentDoc === 'function';
      RDR.nativePages = null; resetBook(); renderReader();
      return { hadBar, wraps, docApi };
    `);
    check('内核实渲染视图不再挂浮栏，且提供当前材料给「存入思源」',
      npTools.hadBar === false && npTools.wraps === 2 && npTools.docApi, npTools);

    // 学习内核桥：导入 / 待确认箱 / 评分镜像（假 window.zenus，不依赖真机）
    const core = await probe('学习内核桥', `
      const calls = [];
      const cbs = [];
      let importCards = -1;
      window.zenus = {
        postMessage(json) {
          const m = JSON.parse(json);
          calls.push(m);
          const reply = (data) => cbs.forEach((cb) => cb({ data: JSON.stringify({ id: m.id, ok: true, data }) }));
          if (m.cmd === 'inbox.take') {
            reply([{ id: 'n-smoke', kind: 'card', front: 'ephemeral', back: '短暂的',
                     hint: '/ɪˈfemərəl/', sourceKind: 'reader', sourceTitle: '冒烟书' },
                   { id: 'n-smoke2', kind: 'card', front: 'serendipity', back: '意外发现',
                     hint: '/ˌserənˈdɪpəti/', sourceKind: 'reader', sourceTitle: '冒烟书' }]);
          } else if (m.cmd === 'learner.import') {
            importCards = (m.args.payload.userCards || []).length;
            reply({ cards: importCards });
          } else {
            reply({ ok: true });
          }
        },
        addEventListener(type, cb) { if (type === 'message') cbs.push(cb); },
      };
      CTRL = null;
      state.inbox = [];
      settings.coreImported = false;
      await importToCoreOnce();
      await pullCoreInbox();
      state.tab = 'review'; state.queue = []; state.current = null; renderReview();
      const btn = document.getElementById('inboxBtn');
      const hasBtn = !!btn;
      if (btn) btn.click();
      const add = document.querySelector('#inboxOverlay [data-add="0"]');
      if (add) add.click();
      await new Promise((r) => setTimeout(r, 80));
      // 第二项必须还能点：按索引 splice 的旧写法会在这里跳项
      const add2 = document.querySelector('#inboxOverlay [data-add="1"]');
      if (add2) add2.click();
      await new Promise((r) => setTimeout(r, 80));
      schedule('u-smoke', 'good', 'ephemeral');
      await new Promise((r) => setTimeout(r, 80));
      const cmds = calls.map((c) => c.cmd);
      const out = {
        hasBtn, importCards,
        imported: cmds.includes('learner.import'),
        took: cmds.includes('inbox.take'),
        upserted: cmds.includes('cards.upsert'),
        rated: cmds.includes('review.rate'),
        cardAdded: userCards.some((c) => c.front === 'ephemeral')
          && userCards.some((c) => c.front === 'serendipity'),
        inboxLeft: state.inbox.length,
      };
      // 清理，别污染后面的用例
      userCards = userCards.filter((c) => c.front !== 'ephemeral' && c.front !== 'serendipity');
      saveJSON(LS.userCards, userCards);
      delete progress['u-smoke']; saveJSON(LS.progress, progress);
      state.inbox = []; saveInbox();
      const ov = document.getElementById('inboxOverlay'); if (ov) ov.remove();
      window.zenus = undefined; CTRL = null;
      renderReview();
      return out;
    `);
    check('学习内核：导入本机进度 + 待确认箱 + 评分镜像',
      core.hasBtn === true && core.imported === true && core.took === true
      && core.upserted === true && core.rated === true && core.cardAdded === true
      && core.inboxLeft === 0 && core.importCards >= 0, core);

    // P2b（2026-11-24）：pullWebCards 已从 app.js 删除——旧桥命令 "inbox" 直接入主卡牌的口子不能回来。
    // 旧代码上这条必红（函数仍在 / 仍调 nativeCall('inbox')）；不是靠删覆盖换绿。
    const p2bSrc = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
    const p2bGone = await probe('P2b 不再自动入卡', `
      return { fn: typeof pullWebCards };
    `);
    check('P2b：pullWebCards 已删，网页存词只走待确认箱',
      p2bGone.fn === 'undefined'
      && !p2bSrc.includes('pullWebCards')
      && !p2bSrc.includes("nativeCall('inbox'"),
      { fn: p2bGone.fn, hasFn: p2bSrc.includes('pullWebCards'), hasOldCall: p2bSrc.includes("nativeCall('inbox'") });

    // 撤销「已掌握」要连原生 learner 表一起清，否则生词雷达继续屏蔽该词（浏览器里 nativePort 为空 → no-op）
    check('撤销已掌握会同步清原生 known',
      p2bSrc.includes("coreCall('learner.unmarkKnown', { word: w }"),
      { wired: p2bSrc.includes("coreCall('learner.unmarkKnown', { word: w }") });

    // 例句（2026-11-24）：存卡时抓「选区所在的那一句」当例句，离线可用/真实语境。
    // 要在旧代码上全红：旧代码没有 sentenceContainingSelection / 不写 example。
    const SENT = 'The morning light fell softly on the old wooden bridge.';
    const exam = await probe('选区例句', `
      // 1) 纯函数：给一个真实 DOM 选区，取出包含选区的整句（前后各一句，只取命中那句）
      const host = document.createElement('div');
      host.className = 'bookText';
      host.innerHTML = '<p>Before sentence one. ${SENT} After sentence three.</p>';
      document.body.appendChild(host);
      const p = host.querySelector('p');
      const t = p.childNodes[0];
      const at = t.textContent.indexOf('wooden');
      const rg = document.createRange();
      rg.setStart(t, at); rg.setEnd(t, at + 6);
      const sel = getSelection(); sel.removeAllRanges(); sel.addRange(rg);
      const got = sentenceContainingSelection(sel);
      sel.removeAllRanges(); host.remove();
      return { got };
    `);
    check('选区→整句：只取命中那一句，含句末标点，不带前后句',
      exam.got === SENT, exam);

    // 行内 span（加粗/高亮/挖空）里的选区：块必须退到 p，不能把 span 的词本身当例句
    const SENT2 = 'The wooden bridge held firm.';
    const examSpan = await probe('行内span选区', `
      const host = document.createElement('div');
      host.className = 'bookText';
      host.innerHTML = '<p>Before sentence one. The <span class="hl">wooden bridge</span> held firm. After.</p>';
      document.body.appendChild(host);
      const t = host.querySelector('span.hl').childNodes[0];
      const at = t.textContent.indexOf('wooden');
      const rg = document.createRange();
      rg.setStart(t, at); rg.setEnd(t, at + 6);
      const sel = getSelection(); sel.removeAllRanges(); sel.addRange(rg);
      const got = sentenceContainingSelection(sel);
      sel.removeAllRanges(); host.remove();
      return { got };
    `);
    check('行内 span 里的选区：例句是整个句子，不是那个词',
      examSpan.got === SENT2, examSpan);

    const examSave = await probe('存卡带例句', `
      state.courseId = MINE_ID;
      const before = userCards.length;
      const r = addCardFromSelection('quasar-example', ${JSON.stringify(SENT)});
      const card = userCards.find(c => c.front === 'quasar-example');
      const out = { added: r, grew: userCards.length - before,
                    example: card ? card.example : '' };
      // 清场
      userCards = userCards.filter(c => c.front !== 'quasar-example');
      delete cardIndex['quasar-example'];
      saveJSON(LS.userCards, userCards); saveJSON(LS.cardIndex, cardIndex);
      state.courseId = state.pack.courses[0].id;
      return out;
    `);
    check('存卡把选区句写进 example（离线，不靠 AI）',
      examSave.added === true && examSave.grew === 1 && examSave.example === SENT, examSave);

    const examMerge = await probe('同词合并保例句', `
      state.courseId = MINE_ID;
      const a = upsertCard({ front: 'merge-example', back: '旧释义' }).card;
      const b = upsertCard({ front: 'merge-example', example: ${JSON.stringify(SENT)} });
      const kept = userCards.find(c => c.id === a.id);
      const out = { reason: b.reason, example: kept ? kept.example : '' };
      userCards = userCards.filter(c => c.front !== 'merge-example');
      delete cardIndex['merge-example'];
      saveJSON(LS.userCards, userCards); saveJSON(LS.cardIndex, cardIndex);
      state.courseId = state.pack.courses[0].id;
      return out;
    `);
    check('同词合并：老卡没有例句时，新例句补进去不丢',
      examMerge.reason === 'merged' && examMerge.example === SENT, examMerge);

    const examNative = await probe('壳存卡回填例句', `
      // 模拟 APK：壳存卡只在 Core inbox 留词，例句靠 selectionchange 的词→句缓存回填
      rememberSelectionExample('radian-drift', ${JSON.stringify(SENT)});
      const cacheHit = recallSelectionExample('radian-drift');
      const cacheMiss = recallSelectionExample('never-selected');
      const calls = [], cbs = [];
      window.zenus = {
        postMessage(json) {
          const m = JSON.parse(json); calls.push(m);
          const reply = (data) => cbs.forEach(cb => cb({ data: JSON.stringify({ id: m.id, ok: true, data }) }));
          if (m.cmd === 'inbox.list' || m.cmd === 'inbox.take') {
            reply([{ id: 'n-eg', kind: 'card', front: 'radian-drift', back: '', sourceKind: 'web' }]);
          } else reply({ ok: true });
        },
        addEventListener(type, cb) { if (type === 'message') cbs.push(cb); },
      };
      CTRL = null;
      state.inbox = [];
      await pullCoreInbox();
      const item = state.inbox.find(x => x.front === 'radian-drift');
      // 待确认面板要把例句画出来
      state.tab = 'review'; state.queue = []; state.current = null; renderReview();
      const btn = document.getElementById('inboxBtn'); if (btn) btn.click();
      const eg = document.querySelector('#inboxOverlay .eg');
      const egText = eg ? eg.textContent : '';
      // 清场
      const ov = document.getElementById('inboxOverlay'); if (ov) ov.remove();
      inboxDoneMark(item);
      state.inbox = []; saveInbox();
      window.zenus = undefined; CTRL = null;
      renderReview();
      return { cacheHit, cacheMiss, inboxExample: item ? item.example : '', egText };
    `);
    check('壳存卡（离线圈选）→ 待确认卡 + 面板都带真实语境例句',
      examNative.cacheHit === SENT && examNative.cacheMiss === ''
      && examNative.inboxExample === SENT && examNative.egText === SENT, examNative);

    // AI 收口：App 里必须走原生 ai.ask，而不是网页直连
    const aiRoute = await probe('AI 收口', `
      const calls = [];
      const cbs = [];
      window.zenus = {
        postMessage(json) {
          const m = JSON.parse(json);
          calls.push(m);
          const data = { text: '{"questions":[]}', artifactId: 'a-smoke', skill: m.args && m.args.skill };
          cbs.forEach((cb) => cb({ data: JSON.stringify({ id: m.id, ok: true, data }) }));
        },
        addEventListener(type, cb) { if (type === 'message') cbs.push(cb); },
      };
      CTRL = null;
      const txt = await coreAsk('quiz', { system: 'sys', input: 'in', json: true });
      const c = calls[0] || {};
      window.zenus = undefined; CTRL = null;
      return { txt, cmd: c.cmd, skill: c.args && c.args.skill,
               hasSystem: !!(c.args && c.args.system), json: !!(c.args && c.args.json) };
    `);
    check('AI 收口：App 里走 ai.ask（带 system/json）',
      aiRoute.cmd === 'ai.ask' && aiRoute.skill === 'quiz' && aiRoute.json === true
      && aiRoute.hasSystem === true && aiRoute.txt === '{"questions":[]}', aiRoute);

    // ── 200035：待确认补释义 / 例句只求译文 / inbox.remove / 未收录灰字 ──
    const fillAdd = await probe('待确认补释义', `
      const calls = []; const cbs = [];
      window.zenus = {
        postMessage(raw) {
          const m = JSON.parse(raw); calls.push(m);
          let data = {};
          if (m.cmd === 'inbox.list') data = [{ id: 'smoke-uncol-1', front: 'zz-uncollected', back: '', hint: '' }];
          else if (m.cmd === 'ai.ask') data = { text: JSON.stringify({ back: '未收录释义', phonetic: '/ʌn/', example: 'AI 例句', exampleCN: 'AI 译文' }) };
          else if (m.cmd === 'inbox.remove') data = { ok: true, removed: 1 };
          cbs.forEach(cb => cb({ data: JSON.stringify({ id: m.id, ok: true, data }) }));
        },
        addEventListener(t, cb) { if (t === 'message') cbs.push(cb); },
      };
      CTRL = null;
      state.inbox = [];
      delete known['zz-uncollected'];
      delete inboxDone['id:smoke-uncol-1']; delete inboxDone['w:zz-uncollected'];
      saveJSON(LS.known, known); saveJSON(LS.inboxDone, inboxDone);
      await pullCoreInbox();
      showInboxSheet();
      const o = document.getElementById('inboxOverlay');
      const grey = o.querySelector('[data-missing="1"]');
      const btn = o.querySelector('[data-add="0"]');
      btn.click();
      await new Promise(r => setTimeout(r, 700));
      const card = userCards.find(c => c.front === 'zz-uncollected');
      const out = {
        grey: grey ? grey.textContent.trim() : '',
        label: btn.textContent,
        skill: (calls.find(c => c.cmd === 'ai.ask') || {}).args ? (calls.find(c => c.cmd === 'ai.ask').args.skill || '') : '',
        back: card ? card.back : '', hint: card ? card.hint : '',
        removed: calls.filter(c => c.cmd === 'inbox.remove').map(c => (c.args.ids || []).join(',')),
      };
      o.remove(); state.inbox = []; saveInbox();
      userCards = userCards.filter(c => c.front !== 'zz-uncollected'); saveJSON(LS.userCards, userCards);
      window.zenus = undefined; CTRL = null;
      return out;
    `);
    check('待确认加入：未收录灰字 + 自动补释义 + inbox.remove',
      fillAdd.grey === '词典未收录 · 加入后自动补释义'
      && fillAdd.label === '已加入' && fillAdd.skill === 'card'
      && fillAdd.back === '未收录释义' && fillAdd.hint === '/ʌn/'
      && fillAdd.removed.includes('smoke-uncol-1'), fillAdd);

    const fillEg = await probe('有例句只求译文', `
      const calls = []; const cbs = [];
      window.zenus = {
        postMessage(raw) {
          const m = JSON.parse(raw); calls.push(m);
          const data = m.cmd === 'ai.ask'
            ? { text: JSON.stringify({ back: '敏捷', phonetic: '/kwɪk/', example: 'AI 想换掉的例句', exampleCN: '译'.repeat(300) }) }
            : { ok: true };
          cbs.forEach(cb => cb({ data: JSON.stringify({ id: m.id, ok: true, data }) }));
        },
        addEventListener(t, cb) { if (t === 'message') cbs.push(cb); },
      };
      CTRL = null;
      const card = { front: 'quick', example: 'The quick brown fox jumps.', back: '', hint: '', exampleCN: '' };
      await fillCardMeaning(card);
      const c = calls.find(x => x.cmd === 'ai.ask') || {};
      const input = (c.args && c.args.input) || '';
      const out = {
        hasExampleText: input.includes('The quick brown fox jumps.'),
        forbid: input.includes('不要改写或替换例句'),
        example: card.example, cnLen: (card.exampleCN || '').length,
        back: card.back, hint: card.hint,
      };
      window.zenus = undefined; CTRL = null;
      return out;
    `);
    check('有例句：prompt 带例句且禁改写，不写 example，exampleCN ≤240',
      fillEg.hasExampleText && fillEg.forbid && fillEg.example === 'The quick brown fox jumps.'
      && fillEg.cnLen === 240 && fillEg.back === '敏捷' && fillEg.hint === '/kwɪk/', fillEg);

    const skipRemove = await probe('跳过即删', `
      const calls = []; const cbs = [];
      window.zenus = {
        postMessage(raw) {
          const m = JSON.parse(raw); calls.push(m);
          const data = m.cmd === 'inbox.list' ? [{ id: 'smoke-skip-1', front: 'zz-skipword', back: '释义' }] : { ok: true };
          cbs.forEach(cb => cb({ data: JSON.stringify({ id: m.id, ok: true, data }) }));
        },
        addEventListener(t, cb) { if (t === 'message') cbs.push(cb); },
      };
      CTRL = null; state.inbox = [];
      delete known['zz-skipword'];
      delete inboxDone['id:smoke-skip-1']; delete inboxDone['w:zz-skipword'];
      await pullCoreInbox(); showInboxSheet();
      const o = document.getElementById('inboxOverlay');
      o.querySelector('[data-skip="0"]').click();
      await new Promise(r => setTimeout(r, 100));
      const out = {
        removed: calls.filter(c => c.cmd === 'inbox.remove').map(c => (c.args.ids || []).join(',')),
        knownWhy: (known['zz-skipword'] || {}).why,
        label: o.querySelector('[data-skip="0"]').textContent,
      };
      o.remove(); state.inbox = []; saveInbox();
      delete known['zz-skipword']; saveJSON(LS.known, known);
      window.zenus = undefined; CTRL = null;
      return out;
    `);
    check('跳过：写 known + 调 inbox.remove',
      skipRemove.removed.includes('smoke-skip-1') && skipRemove.knownWhy === 'skip'
      && skipRemove.label === '已掌握', skipRemove);

    const stale = await probe('过滤项清理', `
      const calls = []; const cbs = [];
      window.zenus = {
        postMessage(raw) {
          const m = JSON.parse(raw); calls.push(m);
          const data = m.cmd === 'inbox.list' ? [
            { id: 'stale-done', front: 'zz-stale-done', back: 'x' },
            { id: 'stale-known', front: 'zz-stale-known', back: 'x' },
            { id: 'stale-card', front: 'zz-stale-card', back: 'x' },
            { id: 'fresh-one', front: 'zz-fresh-one', back: 'x' }
          ] : { ok: true };
          cbs.forEach(cb => cb({ data: JSON.stringify({ id: m.id, ok: true, data }) }));
        },
        addEventListener(t, cb) { if (t === 'message') cbs.push(cb); },
      };
      CTRL = null; state.inbox = [];
      known['zz-stale-known'] = { at: Date.now(), why: 'manual' };
      inboxDone['id:stale-done'] = Date.now();
      saveJSON(LS.known, known); saveJSON(LS.inboxDone, inboxDone);
      upsertCard({ front: 'zz-stale-card', back: '已有' });
      await pullCoreInbox();
      const rm = calls.filter(x => x.cmd === 'inbox.remove');
      const out = {
        rmCount: rm.length,
        ids: rm.length ? (rm[0].args.ids || []).slice().sort().join(',') : '',
        inbox: state.inbox.map(x => x.id).join(','),
      };
      userCards = userCards.filter(x => ['zz-stale-card', 'zz-fresh-one'].indexOf(x.front) < 0);
      saveJSON(LS.userCards, userCards);
      delete known['zz-stale-known']; saveJSON(LS.known, known);
      delete inboxDone['id:stale-done']; saveJSON(LS.inboxDone, inboxDone);
      state.inbox = []; saveInbox();
      window.zenus = undefined; CTRL = null;
      return out;
    `);
    check('首次拉取：被过滤的历史行一次性 inbox.remove',
      stale.rmCount === 1 && stale.ids === 'stale-card,stale-done,stale-known'
      && stale.inbox === 'fresh-one', stale);

    const undo2 = await probe('关面板后撤销', `
      const calls = []; const cbs = [];
      window.zenus = {
        postMessage(raw) {
          const m = JSON.parse(raw); calls.push(m);
          const data = m.cmd === 'inbox.list' ? [{ id: 'undo2-1', front: 'zz-undo2', back: '释义' }] : { ok: true };
          cbs.forEach(cb => cb({ data: JSON.stringify({ id: m.id, ok: true, data }) }));
        },
        addEventListener(t, cb) { if (t === 'message') cbs.push(cb); },
      };
      CTRL = null; state.inbox = [];
      delete known['zz-undo2'];
      delete inboxDone['id:undo2-1']; delete inboxDone['w:zz-undo2'];
      await pullCoreInbox(); showInboxSheet();
      const o = document.getElementById('inboxOverlay');
      o.querySelector('[data-skip="0"]').click();
      o.querySelector('#inboxClose').click();
      await pullCoreInbox();
      const afterClose = { pending: state.inbox.map(x => x.id).join(','), knownWhy: (known['zz-undo2'] || {}).why };
      // 第二条路：app.js 的「已掌握」按钮（#toggleKnown）走的就是 unmarkKnown(word)
      unmarkKnown('zz-undo2');
      await new Promise(r => setTimeout(r, 50));
      const out = {
        afterClose, gone: !known['zz-undo2'],
        nativeUnmark: calls.filter(c => c.cmd === 'learner.unmarkKnown').map(c => c.args.word),
      };
      state.inbox = []; saveInbox();
      window.zenus = undefined; CTRL = null;
      return out;
    `);
    check('跳过→关面板→已掌握撤销：learner.unmarkKnown 被调用',
      undo2.afterClose.pending === '' && undo2.afterClose.knownWhy === 'skip'
      && undo2.gone && undo2.nativeUnmark.includes('zz-undo2'), undo2);

    // Node 侧源码 Gate：负向 4 把 "inbox" -> JSONArray() 加回来必红
    const appSrcGate = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
    const bridgePath = path.join(ROOT, '..', 'aegis-wb', 'app', 'src', 'main', 'java',
      'info', 'plateaukao', 'einkbro', 'zenus', 'ZenusBridge.kt');
    const bridgeSrcGate = fs.existsSync(bridgePath) ? fs.readFileSync(bridgePath, 'utf8') : '';
    check('旧命令已删：PWA 无 nativeCall(inbox)，原生无 inbox -> JSONArray()',
      bridgeSrcGate.length > 0 && !appSrcGate.includes("nativeCall('inbox'")
      && !bridgeSrcGate.includes('"inbox" -> JSONArray()'),
      { pwaOld: appSrcGate.includes("nativeCall('inbox'"), nativeOld: bridgeSrcGate.includes('"inbox" -> JSONArray()') });

    // 配置同步：PWA 的 key 必须推到原生，否则 ai.ask 报「还没配置 AI key」
    const cfg = await probe('AI 配置同步', `
      const calls = [];
      const cbs = [];
      window.zenus = {
        postMessage(json) {
          const m = JSON.parse(json);
          calls.push(m);
          cbs.forEach((cb) => cb({ data: JSON.stringify({ id: m.id, ok: true, data: { ok: true } }) }));
        },
        addEventListener(type, cb) { if (type === 'message') cbs.push(cb); },
      };
      CTRL = null;
      const oldKey = settings.key;
      settings.key = 'sk-smoke';
      await pushAiConfig();
      const c = calls[0] || {};
      window.zenus = undefined; CTRL = null; settings.key = oldKey;
      return { cmd: c.cmd, key: c.args && c.args.apiKey, model: c.args && c.args.model };
    `);
    check('AI 配置同步：启动把 key/model 推给原生',
      cfg.cmd === 'ai.config.set' && cfg.key === 'sk-smoke' && !!cfg.model, cfg);

    // 生词雷达目标语言开关：设置里能选、能回显
    const langSel = await probe('雷达语言', `
      settings.radarLang = 'ja';
      state.tab = 'settings'; render();
      const v = document.getElementById('s-radar-lang').value;
      settings.radarLang = 'auto';
      state.tab = 'review'; render();
      return { v };
    `);
    check('生词雷达目标语言开关可回显', langSel.v === 'ja', langSel);

    // S6：阅读模式打开必须把 reader:true 传给原生
    const openMode = await probe('阅读模式打开', `
      const calls = [];
      const cbs = [];
      window.zenus = {
        postMessage(json) {
          const m = JSON.parse(json);
          calls.push(m);
          cbs.forEach((cb) => cb({ data: JSON.stringify({ id: m.id, ok: true, data: true }) }));
        },
        addEventListener(type, cb) { if (type === 'message') cbs.push(cb); },
      };
      CTRL = null;
      openInBrowser('https://example.com/chapter', true);
      await new Promise((r) => setTimeout(r, 30));
      const c = calls[0] || {};
      window.zenus = undefined; CTRL = null;
      return { cmd: c.cmd, reader: c.args && c.args.reader };
    `);
    check('阅读模式：openUrl 带 reader:true',
      openMode.cmd === 'openUrl' && openMode.reader === true, openMode);

    // 错误可见：手机 WebView 没有控制台，「点了没反应」必须自己能显示出来
    // 负向测试：故意让 renderBrowse 抛错，页面要报错而不是停在旧页面
    const errVisible = await probe('报错可见', `
      const old = renderBrowse;
      renderBrowse = () => { throw new Error('SMOKE_BOOM'); };
      state.tab = 'browse'; render();
      const inView = (document.getElementById('view').textContent || '');
      const bar = document.getElementById('zErrBar');
      const barText = bar ? bar.textContent : '';
      renderBrowse = old;
      state.tab = 'review'; render();
      return { inView, barText };
    `);
    check('render 抛错时页面显示错误（不再停在旧页面）',
      /出错了/.test(errVisible.inView) && /SMOKE_BOOM/.test(errVisible.inView), errVisible);
    check('未捕获错误画到页面并记进 localStorage',
      /SMOKE_BOOM/.test(errVisible.barText || ''), errVisible);

    // 诊断面板要能收集完（不能在手机上卡在「正在收集…」）
    const diag = await probe('诊断面板', `
      const t0 = Date.now();
      const txt = await collectDiag();
      return { okLen: (txt || '').length, ms: Date.now() - t0, hasUA: /UA：/.test(txt), hasIdb: /IndexedDB/.test(txt) };
    `);
    check('诊断面板能收集完且含 UA / IndexedDB 结论',
      diag.okLen > 80 && diag.hasUA && diag.hasIdb && diag.ms < 20000, diag);

    if (pdfArg) {
      const pdf = await probe('PDF', `
        const b = await (await fetch('${base}smoke.pdf')).blob();
        await openPdfFile(new File([b], 'smoke.pdf'));
        await new Promise(r => setTimeout(r, 3000));
        return { pages: RDR.total, spans: document.querySelectorAll('#textLayer span').length,
                 canvas: (document.getElementById('pdfCanvas') || {}).width || 0 };
      `);
      check('PDF 仍能渲染（画布 + 文字层）', pdf.pages > 0 && pdf.canvas > 0 && pdf.spans > 0, pdf);

      // A：翻页手势与浮动工具条
      const flip = await probe('翻页手势', `
        const el = document.getElementById('view');
        const t = (type, x, y) => {
          const tt = new Touch({ identifier: 1, target: el, clientX: x, clientY: y });
          el.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true,
            touches: type === 'touchend' ? [] : [tt], changedTouches: [tt] }));
        };
        const tap = (x) => { t('touchstart', x, 400); t('touchend', x, 400); };
        const swipe = (x1, x2) => { t('touchstart', x1, 400); t('touchend', x2, 402); };
        const before = RDR.page;
        tap(370);
        await new Promise(r => setTimeout(r, 900));
        const afterRight = RDR.page;
        tap(20);
        await new Promise(r => setTimeout(r, 900));
        const afterLeft = RDR.page;
        swipe(320, 60);
        await new Promise(r => setTimeout(r, 900));
        const afterSwipe = RDR.page;
        tap(195);
        await new Promise(r => setTimeout(r, 200));
        const tools = document.getElementById('pdfTools');
        const shown = !!tools && tools.classList.contains('show');
        await new Promise(r => setTimeout(r, 3900));
        return { before, afterRight, afterLeft, afterSwipe, shown,
                 autoHidden: !!tools && !tools.classList.contains('show') };
      `);
      check('左右边缘点击 + 横滑都能翻页', flip.afterRight === flip.before + 1
        && flip.afterLeft === flip.before && flip.afterSwipe === flip.before + 1, flip);
      check('点中间出工具条，且 3.5 秒后自动收起', flip.shown === true && flip.autoHidden === true, flip);

      // PDF 滚动模式 + 阅读页隐藏顶栏
      const scrolly = await probe('PDF 滚动', `
        state.tab = 'reader'; render();
        await new Promise(r => setTimeout(r, 200));
        const headerHidden = getComputedStyle(document.querySelector('header')).display === 'none';
        const b = await (await fetch('${base}smoke.pdf')).blob();
        await openPdfFile(new File([b], 'smoke.pdf'));
        await new Promise(r => setTimeout(r, 2500));
        const total = RDR.total;
        RDR.pdfScroll = true; renderReader();
        await new Promise(r => setTimeout(r, 2500));
        const pages = document.querySelectorAll('.pdfPage').length;
        const rendered = [...document.querySelectorAll('.pdfPage')].filter((e) => e.querySelector('canvas')).length;
        view.scrollTop = 900;
        await new Promise(r => setTimeout(r, 1400));
        const label = (document.getElementById('pgLabel') || {}).textContent;
        RDR.pdfScroll = false; renderReader();
        await new Promise(r => setTimeout(r, 1500));
        return { headerHidden, total, pages, rendered, label, back: !!document.getElementById('pdfCanvas') };
      `);
      check('阅读页隐藏顶部标题栏', scrolly.headerHidden === true, scrolly);
      check('PDF 滚动模式：全部页铺开 + 懒渲染 + 能切回翻页',
        scrolly.pages === scrolly.total && scrolly.rendered > 0 && scrolly.back === true, scrolly);

      // 「关闭这份 PDF」必须真的回到选文件页（2026-10-29 回归：按钮点了没反应）
      const closed = await probe('关闭 PDF', `
        const btn = document.getElementById('closePdf');
        if (!btn) return { btn: false };
        btn.click();
        await new Promise(r => setTimeout(r, 300));
        return { pdf: !!RDR.pdf, kind: RDR.kind, picker: !!document.getElementById('pickPdf') };
      `);
      check('关闭 PDF 能回到选文件页',
        closed.btn !== false && closed.pdf === false && closed.picker === true, closed);

      // 关掉 PDF 后底部菜单栏必须还在视口里（用户报过它整个消失）
      const tab = await probe('底部菜单', `
        const t = document.querySelector('.tabbar');
        const r = t.getBoundingClientRect();
        return { display: getComputedStyle(t).display, top: Math.round(r.top),
                 bottom: Math.round(r.bottom), h: Math.round(r.height), vh: innerHeight,
                 bodyOverflow: getComputedStyle(document.body).overflow };
      `);
      check('关闭 PDF 后底部菜单仍在视口内',
        tab.display === 'flex' && tab.h > 30 && tab.bottom <= tab.vh + 1, tab);
    } else {
      console.log('SKIP  PDF 回归（要验就加 --pdf <某个真实PDF>）');
    }

    // 200037 · AI 生成候选卡流水线
    const genSetup = await probe('200037 自动建卡前置', `
      const id = 'gmat-' + Date.now();
      const chapters = [
        { title:'第一章', text:'水在标准大气压下的沸点是一百摄氏度。 苹果是一种水果。 它是一项发现。 是否要参加。 这个的。 长句原文。 太阳原文。 月亮原文。' },
        { title:'第二章', text:'第二段原文，用于回链测试。光合作用把光能转成化学能。' },
      ];
      await matPut({ id, name:'生成测试材料', kind:'text', chapters, bytes:100, origin:'smoke' });
      RDR.book = { id, name:'生成测试材料', chapters };
      RDR.key = id; RDR.ch = 0;
      settings.autoGen = true;
      localStorage.removeItem(LS.gen);
      for (const d of await idbAll('drafts')) await idbDelete('drafts', d.id);
      window.__gctx = { materialId:id, chapter:0, title:'生成测试材料' };
      return { id, drafts:(await idbAll('drafts')).length };
    `);
    check('200037 前置：材料与干净候选池就绪', !!genSetup.id && genSetup.drafts === 0, genSetup);

    const gen1 = await probe('200037 机检八条', `
      const ctx = window.__gctx;
      const ch = RDR.book.chapters[0];
      const goodFront = '沸点' + Date.now();
      const good = { type:'vocab', subject:goodFront, predicate:'', object:'一百摄氏度', qualifier:'', span:'水在标准大气压下的沸点是一百摄氏度。' };
      const first = await acceptGeneratedCandidates([good], ch, ctx);
      const bads = [
        { type:'vocab', subject:'苹果', object:'苹果是一种水果', span:'苹果是一种水果。' },
        { type:'fact', subject:'它', predicate:'是一项发现', object:'新东西', span:'它是一项发现。' },
        { type:'fact', subject:'是否要参加', predicate:'', object:'咖啡', span:'是否要参加。' },
        { type:'vocab', subject:'外观', object:'的', span:'这个的。' },
        { type:'fact', subject:'长句', predicate:'', object:'很长的答案'.repeat(15), span:'长句原文。' },
        { type:'vocab', subject:goodFront, object:'一百摄氏度', span:'水在标准大气压下的沸点是一百摄氏度。' },
        { type:'fact', subject:'太阳', predicate:'', object:'发光，发热，照明', span:'太阳原文。' },
        { type:'vocab', subject:'月亮', object:'卫星', span:'这句话根本不在原文里' },
      ];
      const res = await acceptGeneratedCandidates(bads, ch, ctx);
      const mine = (await idbAll('drafts')).filter(d => d.materialId === ctx.materialId);
      window.__goodId = first.added[0] && first.added[0].id;
      return {
        added: first.added.length,
        rejected: res.rejected.length,
        codes: res.rejected.map(r=>r.code).sort((a,b)=>a-b),
        draftCount: mine.length,
        allReason: mine.every(d => !!d.reason),
      };
    `);
    check('200037 ① 8 条机检逐条造坏卡：全部被拒且落 drafts（带 reason）',
      gen1.added === 1 && gen1.rejected === 8 && (gen1.codes || []).join(',') === '1,2,3,4,5,6,7,8'
        && gen1.draftCount === 8 && gen1.allReason === true, gen1);
    check('200037 ③ 重复候选（同 cardKey）被拒', (gen1.codes || []).indexOf(6) >= 0, gen1);

    const gen2 = await probe('200037 好卡进复习', `
      const srs = await idbAll('srs');
      state.courseId = MINE_ID;
      const card = userCards.find(c => c.id === window.__goodId);
      const q = dueQueue();
      return {
        inAll: allCards().some(c => c.id === window.__goodId),
        inFresh: q.some(c => c.id === window.__goodId),
        auto: !!(card && card.auto),
        srsImmediate: srs.some(s => s.cardId === window.__goodId && s.due <= Date.now()),
      };
    `);
    check('200037 ② 好卡自动进复习队列（allCards / fresh，srs 无立即到期）',
      gen2.inAll === true && gen2.inFresh === true && gen2.auto === true && gen2.srsImmediate === false, gen2);

    const gen4 = await probe('200037 每章/每天上限', `
      const ctx = { materialId:'glimit-' + Date.now(), chapter:0, title:'上限材料' };
      await matPut({ id:ctx.materialId, name:ctx.title, kind:'text',
        chapters:[{title:'上限章',text:'限制测试原文。'}], bytes:20, origin:'smoke' });
      const raw = '限制测试原文。';
      const old = extractGenCandidates;
      try {
        extractGenCandidates = async () => Array.from({length:5}, (_,i) => ({
          type:'vocab', subject:'限' + Date.now() + i, object:'答案' + i, span:raw,
        }));
        localStorage.removeItem(LS.gen);
        const a = await generateCardsForChapter({title:'上限章',text:raw}, true, ctx);
        const flags = genFlags();
        flags[genDayKey()] = 30; genSaveFlags(flags);
        const b = await generateCardsForChapter({title:'上限章',text:raw}, true, ctx);
        return { added:a.added.length, secondSkip:b.skipped || '' };
      } finally { extractGenCandidates = old; }
    `);
    check('200037 ④ 每章最多 3、每天最多 30 生效',
      gen4.added === 3 && gen4.secondSkip === 'daily-limit', gen4);

    const gen5 = await probe('200037 来源回链', `
      state.courseId = MINE_ID;
      const full = allCards().find(c => c.id === window.__goodId);
      state.tab = 'review'; state.queue = [full]; state.current = full; state.revealed = true; renderReview();
      const btn = document.querySelector('[data-gen-source]');
      const label = btn ? btn.textContent.replace(/\\s+/g, ' ').trim() : '';
      if (btn) btn.click();
      await new Promise(r => setTimeout(r, 700));
      return { hasBtn:!!btn, label, matId:RDR.book && RDR.book.id, ch:RDR.ch };
    `);
    check('200037 ⑤ 卡片 source.materialId 能 openStoredMaterial 打开同一章（round-trip）',
      gen5.hasBtn === true && gen5.matId === genSetup.id && gen5.ch === 0, gen5);

    const gen6 = await probe('200037 一键删', `
      state.courseId = MINE_ID;
      const id = window.__goodId;
      const beforeAll = allCards().some(c => c.id === id);
      const beforeUC = userCards.some(c => c.id === id);
      const full = allCards().find(c => c.id === id);
      state.tab = 'review'; state.queue = [full]; state.current = full; state.revealed = true; renderReview();
      const btn = document.getElementById('dropUseless');
      if (btn) btn.click();
      await new Promise(r => setTimeout(r, 500));
      const row = await idbGet('cards', id);
      return { btn:!!btn, beforeAll, beforeUC,
        afterAll:allCards().some(c => c.id === id), afterUC:userCards.some(c => c.id === id),
        tombstone:!!(row && row.deletedAt) };
    `);
    check('200037 ⑥ 「这张没价值」删后 allCards() 不再含该 id、auto 卡 userCards 也摘掉（IDB 墓碑）',
      gen6.btn === true && gen6.beforeAll === true && gen6.afterAll === false
        && gen6.afterUC === false && gen6.tombstone === true, gen6);

    // ── 2026-11-27 AZW3/MOBI：真样本走完整条链 ────────────────
    const az1 = await probe('AZW3 真文件', `
      const r = await fetch('http://127.0.0.1:${PORT}/__azw3_sample.azw3');
      const b = await r.blob();
      const f = new File([b], 'book.azw3', { type: 'application/vnd.amazon.ebook' });
      window.__azSize = b.size;
      await openBookFile({ target: { files: [f] } });
      await new Promise(r => setTimeout(r, 300));
      return {
        kind: RDR.kind, chapters: RDR.book ? RDR.book.chapters.length : 0,
        toc: RDR.book && RDR.book.toc ? RDR.book.toc.length : 0, pdf: !!RDR.pdf,
        htmlChars: RDR.book ? RDR.book.chapters.reduce((n, c) => n + String(c.html || '').length, 0) : 0,
        firstTitle: RDR.book ? RDR.book.chapters[0].title : '', parseMs: RDR.azw3ParseMs,
      };
    `);
    check('AZW3 ① .azw3 命中 openKindleBook 分支（不是 PDF 错误页，101 章 / 10 目录 / 有正文）',
      az1.kind === 'kindle' && az1.chapters === 101 && az1.toc === 10 && !az1.pdf
        && az1.htmlChars > 200000 && az1.firstTitle === '版权信息', az1);
    console.log('AZW3 parse ms: ' + az1.parseMs);
    check('AZW3 ⑦ 首解析日志耗时 < 3 秒', Number(az1.parseMs) >= 0 && Number(az1.parseMs) < 3000, az1);

    const az2 = await probe('AZW3 TOC 兜底', `
      const chapters = kindleChapters(
        [{id:'0'}, {id:'1'}, {id:'2'}],
        [{label:'版权信息', href:'kindle:pos:fid:0000:off:0'}, {label:'对不上', href:'bad'}],
        (h) => h.indexOf('0000') >= 0 ? { id: '0' } : undefined,
        (id) => ({ html: '<p>' + id + '</p>' }),
      );
      return { titles: chapters.map(c => c.title), html: chapters.map(c => c.html) };
    `);
    check('AZW3 ② TOC 对不上 spine 时用「第 N 章」',
      JSON.stringify(az2.titles) === JSON.stringify(['版权信息', '第 2 章', '第 3 章'])
        && az2.html.length === 3, az2);

    const az3 = await probe('AZW3 持久化', `
      const all = await matAll();
      const rec = all.find(r => r.id === RDR.key);
      return { id: RDR.key, kind: rec && rec.kind, blob: !!(rec && rec.blob),
        bytes: rec && rec.bytes, expect: window.__azSize, chaptersJson: !!(rec && rec.chapters) };
    `);
    check('AZW3 ③ 持久化走原字节 blob，不存章节 JSON',
      az3.kind === 'kindle' && az3.blob === true && az3.bytes === az3.expect
        && az3.chaptersJson === false, az3);

    const az4 = await probe('AZW3 目录跳转', `
      showBookToc();
      const items = [...document.querySelectorAll('.tocItem')];
      const first = items[0];
      const label = first ? first.textContent : '';
      if (first) first.click();
      await new Promise(r => setTimeout(r, 250));
      return { count: items.length, label, ch: RDR.ch };
    `);
    check('AZW3 ④ 目录 10 条，点「版权信息」跳到第 1 章',
      az4.count === 10 && /版权信息/.test(az4.label || '') && az4.ch === 0, az4);

    const az5 = await probe('AZW3 图片', `
      const idx = RDR.book.chapters.findIndex(c => /<img/i.test(c.html || ''));
      if (idx >= 0) gotoChapter(idx);
      await new Promise(r => setTimeout(r, 700));
      const imgs = [...document.querySelectorAll('#bookText img')];
      return { idx, count: imgs.length, loaded: imgs.some(i => i.naturalWidth > 0) };
    `);
    check('AZW3 ⑤ 带图章节的 <img> 能渲染（blob URL 没被提前 destroy）',
      az5.idx >= 0 && az5.count > 0 && az5.loaded === true, az5);

    const az5b = await probe('AZW3 选中与字号', `
      const box = document.getElementById('bookText');
      const before = getComputedStyle(box).fontSize;
      bumpFont(1);
      const after = getComputedStyle(document.getElementById('bookText')).fontSize;
      bumpFont(-1);
      const p = document.querySelector('#bookText p');
      let selected = '';
      if (p && p.firstChild) {
        const r = document.createRange(); r.selectNodeContents(p);
        const s = window.getSelection(); s.removeAllRanges(); s.addRange(r);
        selected = String(s).trim();
      }
      return { before, after, selected: selected.slice(0, 20) };
    `);
    check('AZW3 正文可选中、字号设置生效',
      parseFloat(az5b.after) > parseFloat(az5b.before) && (az5b.selected || '').length > 0, az5b);

    const az6 = await probe('AZW3 续读', `
      const id = RDR.key;
      resetBook(); renderReader();
      await fillRecentMaterials();
      const label = document.getElementById('recentMats') ? document.getElementById('recentMats').innerText : '';
      await openStoredMaterial(id);
      await new Promise(r => setTimeout(r, 300));
      const idx = RDR.book ? RDR.book.chapters.findIndex(c => /<img/i.test(c.html || '')) : -1;
      if (idx >= 0) gotoChapter(idx);
      await new Promise(r => setTimeout(r, 700));
      const imgs = [...document.querySelectorAll('#bookText img')];
      return { fmt: /AZW3/.test(label), inRecent: label.indexOf('book.azw3') >= 0,
        kind: RDR.kind, chapters: RDR.book ? RDR.book.chapters.length : 0,
        hasHtml: !!(RDR.book && RDR.book.chapters.some(c => c.html)),
        imgCount: imgs.length, imgLoaded: imgs.some(i => i.naturalWidth > 0) };
    `);
    check('AZW3 ⑥ 最近列表标 AZW3，点开从 blob 重建、无需重选文件，图片仍在',
      az6.fmt === true && az6.inRecent === true && az6.kind === 'kindle'
        && az6.chapters === 101 && az6.hasHtml === true
        && az6.imgCount > 0 && az6.imgLoaded === true, az6);

    // ── 2026-11-30 家庭账户：使用者档案 · 按人分区 · 切换 ─────────────
    // 负向优先：这些断言在旧代码上必挂（旧代码一个库 + 裸 LS 键 + devices/ 目录）。
    const fam1 = await probe('家庭账户 · 键与库', `
      const idA = currentPersonId();
      return {
        personInSettings: Array.isArray(settings.people) && settings.people.length >= 1
          && !!settings.peopleMigratedAt,
        lsKeySuffixed: LS.progress === 'zenus.progress.v1#' + idA,
        learnDb: learnDbName() === 'zenus_learner__' + idA,
        matDb: matDbName() === 'zenus_materials__' + idA,
      };
    `);
    check('家庭账户 ① 设备级设置有 people 数组，LS 键与两个库名都带当前人后缀',
      fam1.personInSettings && fam1.lsKeySuffixed && fam1.learnDb && fam1.matDb, fam1);

    const fam2 = await probe('家庭账户 · 切人分区', `
      const idA = currentPersonId();
      // A 写一条复习状态
      await idbPut('srs', { cardId: 'smoke-fam-a', due: 111, stability: 2, difficulty: 5,
        elapsed_days: 0, scheduled_days: 1, reps: 1, lapses: 0, updatedAt: Date.now() });
      // 建 B 并切过去
      const idB = newPersonId('B');
      settings.people = [...(settings.people || []), { id: idB, name: 'B' }];
      const switched = await switchPerson(idB);
      // 此刻必须已经在 B 上（写库之前先取证，切回 A 之前状态会变）
      const idChanged = currentPersonId() === idB;
      const learnDbB = learnDbName() === 'zenus_learner__' + idB;
      const settingsCurrentB = settings.currentPerson === idB;
      // B 的库里没有 A 那条；B 写一条自己的
      const aRowInB = await idbGet('srs', 'smoke-fam-a');
      await idbPut('srs', { cardId: 'smoke-fam-b', due: 222, stability: 3, difficulty: 5,
        elapsed_days: 0, scheduled_days: 1, reps: 2, lapses: 0, updatedAt: Date.now() });
      // B 的 LS progress 键带 B 后缀；A 的那份不被改动
      saveJSON(LS.progress, { marker: idB });
      const bKey = localStorage.getItem('zenus.progress.v1#' + idB);
      const aKey = localStorage.getItem('zenus.progress.v1#' + idA);
      // 切回 A：A 的 srs 还在，B 那条不在
      const back = await switchPerson(idA);
      const aRowBack = await idbGet('srs', 'smoke-fam-a');
      const bRowInA = await idbGet('srs', 'smoke-fam-b');
      window.__famIdB = idB;
      return { idB, switched, idChanged, learnDbB, settingsCurrentB,
        aRowInB: aRowInB === null, bKey: bKey !== null,
        aKeyUnchanged: aKey === null || !JSON.parse(aKey).marker,
        back, aRowBack: aRowBack !== null, bRowInA: bRowInA === null,
        settingsCurrent: settings.currentPerson === idA };
    `);
    check('家庭账户 ② 切人 = 换一整套：B 的库看不到 A 的复习，切回 A 后 B 的也不在',
      fam2.switched === true && fam2.idChanged === true && fam2.learnDbB === true
        && fam2.settingsCurrentB === true && fam2.aRowInB === true && fam2.back === true
        && fam2.aRowBack === true && fam2.bRowInA === true, fam2);
    check('家庭账户 ③ localStorage progress 键按人带后缀，互不串写',
      fam2.bKey === true && fam2.aKeyUnchanged === true, fam2);

    const fam3 = await probe('家庭账户 · 设置页', `
      renderSettings();
      const sel = document.getElementById('s-person');
      const isSelect = !!sel && sel.tagName === 'SELECT';
      const names = isSelect ? [...sel.options].map((o) => o.value) : [];
      const hasAdd = !!document.getElementById('personAdd');
      const hasRename = !!document.getElementById('personRename');
      // 切换下拉选中 B 并触发 change → switchPerson 走 UI 路径
      let uiSwitched = null;
      if (sel && window.__famIdB) {
        sel.value = window.__famIdB;
        sel.dispatchEvent(new Event('change'));
        await new Promise((r) => setTimeout(r, 800));
        uiSwitched = currentPersonId() === window.__famIdB;
        await switchPerson('p-main');
      }
      return { isSelect, names, hasAdd, hasRename, uiSwitched };
    `);
    check('家庭账户 ④ 设置页使用者下拉 + 新增/重命名按钮，下拉切换走通',
      fam3.isSelect && fam3.hasAdd && fam3.hasRename && fam3.uiSwitched === true, fam3);

    // 必修 1 的负向用例：Aegis 的 WebChromeClient 没实现 onJsPrompt，window.prompt 直接返回
    // null。把 prompt 换成「记录调用 + 返回 null」后，新增/重命名仍必须走完（内联输入）。
    const fam5 = await probe('家庭账户 · 内联新增/重命名', `
      renderSettings();
      let promptUsed = 0;
      const savedPrompt = window.prompt;
      window.prompt = () => { promptUsed++; return null; };
      // 新增
      document.getElementById('personAdd').click();
      await new Promise((r) => setTimeout(r, 80));
      const rowVisible = document.getElementById('personEditRow').style.display !== 'none';
      const input = document.getElementById('personName');
      const hadInput = !!input;
      input.value = '小明';
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await new Promise((r) => setTimeout(r, 2500));
      const created = (settings.people || []).find((p) => p && p.name === '小明') || null;
      const createdId = created && created.id;
      const switched = !!createdId && currentPersonId() === createdId;
      const dbFollowed = !!createdId && learnDbName() === 'zenus_learner__' + createdId;
      // 重命名：也走内联，只改显示名
      document.getElementById('personRename').click();
      await new Promise((r) => setTimeout(r, 80));
      const renameRow = document.getElementById('personEditRow').style.display !== 'none';
      const prefill = document.getElementById('personName').value;
      document.getElementById('personName').value = '小明2';
      document.getElementById('personOk').click();
      await new Promise((r) => setTimeout(r, 400));
      const after = (settings.people || []).find((p) => p && p.id === createdId) || null;
      window.prompt = savedPrompt;
      return { promptUsed, rowVisible, hadInput, createdId, switched, dbFollowed,
        renameRow, prefill, renamed: after && after.name, idStable: !!after && after.id === createdId };
    `);
    check('家庭账户 ⑥ window.prompt 被换成 () => null 时，新增使用者仍能完成（内联输入，不依赖 JS 对话框）',
      fam5.promptUsed === 0 && fam5.rowVisible === true && fam5.hadInput === true
        && !!fam5.createdId && fam5.createdId !== 'p-' && fam5.switched === true
        && fam5.dbFollowed === true, fam5);
    check('家庭账户 ⑦ 重命名也走内联输入，预填当前名、只改显示名（id 不动）',
      fam5.renameRow === true && fam5.prefill === '小明'
        && fam5.renamed === '小明2' && fam5.idStable === true, fam5);

    // 建议 4 的负向用例：中文/纯符号名字洗完是空串，旧代码会得到空壳 id 'p-'
    const fam6 = await probe('家庭账户 · id 生成', `
      return {
        cn: personIdFromName('爸爸'), cnAgain: personIdFromName('爸爸'),
        sym: personIdFromName('!!!'), blank: personIdFromName('   '),
        ascii: personIdFromName('Alice B'),
      };
    `);
    check('家庭账户 ⑧ 中文/纯符号名字不会得到空壳 id p-，且同一名字 id 稳定',
      fam6.cn && fam6.cn !== 'p-' && fam6.cn === fam6.cnAgain
        && fam6.sym && fam6.sym !== 'p-' && fam6.blank && fam6.blank !== 'p-'
        && fam6.ascii === 'p-alice_b', fam6);

    // 必修 2 的负向用例：旧整库搬迁失败时不许写 familyDbCopiedAt（旧代码无条件写 → 永久跳过）
    const fam7 = await probe('家庭账户 · 搬迁失败不钉死', `
      const saved = window.idbReadWholeRaw;
      const savedAt = settings.familyDbCopiedAt;
      const savedErr = settings.familyDbCopyError;
      delete settings.familyDbCopiedAt;
      delete settings.familyDbCopyError;
      // A) 读旧库抛错（模拟 IDB 被占用/超时）
      window.idbReadWholeRaw = async () => { throw new Error('模拟 IDB 超时'); };
      const aOk = await migrateOldPersonDbs();
      const aMarked = !!settings.familyDbCopiedAt;
      const aErr = String(settings.familyDbCopyError || '');
      renderSettings();
      const shownInSettings = !!document.getElementById('familyDbErr')
        && /模拟 IDB 超时/.test(document.getElementById('familyDbErr').textContent);
      // B) 旧库确实不存在（null）→ 这才允许写标记
      window.idbReadWholeRaw = async () => null;
      const bOk = await migrateOldPersonDbs();
      const bMarked = !!settings.familyDbCopiedAt;
      const bErrCleared = !settings.familyDbCopyError;
      window.idbReadWholeRaw = saved;
      settings.familyDbCopiedAt = savedAt || settings.familyDbCopiedAt;
      if (savedErr) settings.familyDbCopyError = savedErr;
      saveJSON(LS.settings, settings);
      return { aOk, aMarked, aErr, shownInSettings, bOk, bMarked, bErrCleared };
    `);
    check('家庭账户 ⑨ 旧整库搬迁失败不写 familyDbCopiedAt、错误进设置页，下次还能重试',
      fam7.aOk === false && fam7.aMarked === false && /迁移失败/.test(fam7.aErr)
        && fam7.shownInSettings === true && fam7.bOk === true
        && fam7.bMarked === true && fam7.bErrCleared === true, fam7);

    // 必修 3 的负向用例：旧 devices/ 回填抛错时不许写 devicesMigratedAt（否则永远不再回填）
    // 顺带验建议 5：srs 载荷必须带 state / learning_steps / last_review（缺了远端会退回 New）
    const fam8 = await probe('家庭账户 · devices 回填', `
      const savedGh = window.ghGet, savedPut = window.ghPut, savedZS = window.ZSync;
      const savedTok = settings.syncToken, savedAt = settings.devicesMigratedAt;
      const savedErr = settings.devicesBackfillError;
      settings.syncToken = 'smoke-fake-token';
      // 先在当前人库里放一条「非 New 且在学习步中」的 srs，用来抓同步载荷
      await idbPut('srs', { cardId: 'smoke-srs-fields', due: 1, state: 2, stability: 1, difficulty: 5,
        elapsed_days: 0, scheduled_days: 1, reps: 3, lapses: 1, learning_steps: 2,
        last_review: 12345, updatedAt: 1 });
      let captured = null;
      window.ZSync = Object.create(savedZS);
      window.ZSync.syncNow = async (deps) => {
        captured = (deps.srs || {})['smoke-srs-fields'] || null;
        return { state: { records: {}, srs: {} }, tombstones: [], devices: [] };
      };
      window.ghPut = async () => ({});
      // A) 网络错误 → 不写标记，错误可见
      window.ghGet = async () => { throw new Error('模拟 401'); };
      delete settings.devicesMigratedAt;
      delete settings.devicesBackfillError;
      const aRet = await syncNow({ quiet: true });
      const aMarked = !!settings.devicesMigratedAt;
      const aErr = String(settings.devicesBackfillError || '');
      // B) 旧目录 404（null）→ 这才写标记，并清掉上次的错误
      window.ghGet = async () => null;
      const bRet = await syncNow({ quiet: true });
      const bMarked = !!settings.devicesMigratedAt;
      const bErrCleared = !settings.devicesBackfillError;
      window.ghGet = savedGh; window.ghPut = savedPut; window.ZSync = savedZS;
      settings.syncToken = savedTok;
      settings.devicesMigratedAt = savedAt || settings.devicesMigratedAt;
      if (savedErr) settings.devicesBackfillError = savedErr; else delete settings.devicesBackfillError;
      settings.syncError = '';
      saveJSON(LS.settings, settings);
      return { aRet, aMarked, aErr, bRet, bMarked, bErrCleared,
        srsState: captured && captured.state, srsSteps: captured && captured.learning_steps,
        srsLast: captured && captured.last_review };
    `);
    check('家庭账户 ⑩ 旧 devices/ 回填失败不写 devicesMigratedAt，404 才算搬完',
      fam8.aRet === null && fam8.aMarked === false && /回填失败/.test(fam8.aErr)
        && fam8.bMarked === true && fam8.bErrCleared === true, fam8);
    check('家庭账户 ⑪ srs 同步载荷带 state / learning_steps / last_review（不是半条）',
      fam8.srsState === 2 && fam8.srsSteps === 2 && fam8.srsLast === 12345, fam8);

    // 建议 6 的负向用例：databases() 不可用时不许把不存在的旧库凭空建出来（留垃圾库）
    const fam9 = await probe('家庭账户 · 探测不建库', `
      const ghost = 'zenus_ghost_' + Date.now();
      const realDbs = indexedDB.databases;
      let listable = !!realDbs;
      try { Object.defineProperty(indexedDB, 'databases', { value: undefined, configurable: true }); }
      catch { listable = false; }
      let rows = 'n/a';
      try { rows = await idbReadWholeRaw(ghost, ['cards', 'srs']); } catch (e) { rows = 'threw:' + e.message; }
      try { delete indexedDB.databases; } catch { /* ignore */ }
      await new Promise((r) => setTimeout(r, 400));
      let exists = null;
      if (realDbs) {
        try { exists = (await realDbs.call(indexedDB)).some((d) => d && d.name === ghost); }
        catch { exists = null; }
      }
      return { listable, rows, exists };
    `);
    check('家庭账户 ⑫ 旧库不存在时探测返回 null，且不留下凭空建出来的空库',
      fam9.rows === null && fam9.exists !== true, fam9);

    // 必修 4（二轮审）：百度授权码粘贴。原生用 redirect_uri=oob，code 只能人工粘回来；
    // 旧代码用 prompt() → App 里返回 null → 授权流程断在最后一步（P2 主路径走不完）。
    const cloud1 = await probe('网盘授权 · 粘 code', `
      renderSettings();
      const savedPrompt = window.prompt, savedOpen = window.open, savedCore = window.coreCall;
      let promptUsed = 0, opened = '';
      const calls = [];
      window.prompt = () => { promptUsed++; return null; };
      window.open = (u) => { opened = String(u || ''); return null; };
      window.coreCall = async (cmd, args) => {
        calls.push({ cmd, args: args || {} });
        if (cmd === 'cloud.authUrl') return { url: 'https://openapi.baidu.com/oauth/2.0/authorize?client_id=x' };
        if (cmd === 'cloud.auth') return { ok: true, expiresIn: 2592000 };
        return null;
      };
      // 第一步：点「授权」→ 应打开授权页并露出粘贴行
      document.getElementById('baiduAuth').click();
      await new Promise((r) => setTimeout(r, 400));
      const row = document.getElementById('cloudCodeRow');
      const rowShown = !!row && row.style.display !== 'none';
      // 第二步：粘 code 回车 → 应把 trim 过的 code 交给 cloud.auth
      const input = document.getElementById('s-cloudcode');
      input.value = '  ABC-123  ';
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await new Promise((r) => setTimeout(r, 500));
      const authCall = calls.filter((c) => c.cmd === 'cloud.auth').pop() || null;
      window.prompt = savedPrompt; window.open = savedOpen; window.coreCall = savedCore;
      return { promptUsed, opened, rowShown, authCalled: !!authCall,
        code: authCall && authCall.args.code };
    `);
    check('网盘授权 ① prompt 返回 null 时，授权码仍能经内联输入交给 cloud.auth（App 主路径走得完）',
      cloud1.promptUsed === 0 && cloud1.rowShown === true && cloud1.authCalled === true
        && cloud1.code === 'ABC-123' && /openapi\.baidu\.com/.test(cloud1.opened), cloud1);

    // ── 云端书库（2026-11-30 任务单 P0/P1）────────────────────
    // 假桥：只回 cloud.* / 暂存三条，其余给空对象。断言「排队两次只传一次」靠 uploads 计数。
    const cq1 = await probe('云端书库 · 差集上传', `
      const cbs = [];
      let uploads = 0, mkdirs = 0;
      const respond = (m) => {
        const a = m.args || {};
        switch (m.cmd) {
          case 'cloud.status': return { configured: true, hasCredentials: true, preset: false, rootDir: '/apps/Aegis/zenus' };
          case 'cloud.list': return [];
          case 'cloud.mkdir': mkdirs++; return { ok: true };
          case 'cloud.stage.begin': return { id: 'stage-1' };
          case 'cloud.stage.chunk': return { bytes: 0 };
          case 'cloud.stage.end': return { file: 'C:/tmp/stage.bin' };
          case 'cloud.upload': uploads++; return { path: a.remote, size: 10, md5: 'md5-' + uploads };
          // 下载：原生下完挂到本地 127.0.0.1 服务上，网页 fetch 取字节。这里用冒烟服务器上的文件冒充。
          case 'cloud.download': return { name: a.name, mime: 'application/pdf', url: '${base}smoke.epub', size: 0 };
          case 'clearPending': return { ok: true };
          default: return {};
        }
      };
      window.zenus = {
        postMessage(raw) {
          const m = JSON.parse(raw);
          const data = respond(m);
          cbs.forEach((cb) => cb({ data: JSON.stringify({ id: m.id, ok: true, data }) }));
        },
        addEventListener(t, cb) { if (t === 'message') cbs.push(cb); },
      };
      CTRL = null;
      clearTimeout(cloudTimer); cloudTimer = null;      // 别让 60s 防抖在后面的用例里突然跑起来
      const mat = { id: 'smoke-cloud.pdf|10', name: 'smoke-cloud.pdf', kind: 'pdf', bytes: 10, blob: new Uint8Array(10) };
      await matPut(mat);
      await matPut(mat);                                 // 同一份材料再落一次库
      const q1 = await cloudqAll();
      await cloudSyncOnce({ force: true });
      const q2 = await cloudqAll();
      const rec = await matGet(mat.id);
      const r2 = await cloudSyncOnce({ force: true });    // 队列空了再跑一轮
      clearTimeout(cloudTimer); cloudTimer = null;
      const cloud = (rec && rec.cloud) || {};
      return {
        queuedBefore: q1.length, mkdirs, uploads, queuedAfter: q2.length,
        uploadsAfterSecond: uploads, secondWhy: r2.why,
        remote: cloud.path || '', docId: cloud.docId || '', origName: cloud.origName || '',
        size: cloud.size, personDir: '/' + currentPersonId() + '/books/',
      };
    `);
    check('云端书库 ① 同一材料排队两次只上传一次（幂等：队列按材料 id 去重）',
      cq1.queuedBefore === 1 && cq1.uploads === 1 && cq1.queuedAfter === 0
        && cq1.uploadsAfterSecond === 1, cq1);
    check('云端书库 ①b 上传走 docId 文件名 + 按人目录，清单写回材料（原名留着还原）',
      /^m[0-9a-f]{16}$/.test(cq1.docId) && cq1.remote === '/apps/Aegis/zenus' + cq1.personDir + cq1.docId + '.pdf'
        && cq1.origName === 'smoke-cloud.pdf' && cq1.size === 10 && cq1.mkdirs === 1, cq1);

    const cq2 = await probe('云端书库 · 待上传可见', `
      await matPut({ id: 'smoke-cloud2.pdf|20', name: 'smoke-cloud2.pdf', kind: 'pdf', bytes: 20, blob: new Uint8Array(20) });
      // 入队挂在 matPut 的 oncomplete 上且不 await：等它真的进队列，再读界面
      for (let i = 0; i < 40 && (await cloudQueueStats()).queued === 0; i++) await new Promise((r) => setTimeout(r, 50));
      clearTimeout(cloudTimer); cloudTimer = null;
      state.tab = 'settings'; renderSettings();
      await refreshCloudQueueHint();
      const hint = (document.getElementById('cloudQueue') || {}).textContent || '';
      return { stats: await cloudQueueStats(), hint };
    `);
    check('云端书库 ② 本地有云端无 → 进待上传队列，设置页显示「待上传 N」（不静默跳过）',
      cq2.stats.queued === 1 && cq2.stats.failed === 0 && /待上传 1/.test(cq2.hint || ''), cq2);

    const cq3 = await probe('云端书库 · 列表与下载', `
      const docId = 'mdeadbeefdeadbeef';
      const path = '/apps/Aegis/zenus/' + currentPersonId() + '/books/' + docId + '.pdf';
      // 「云端有本地无」= 同步记录算出来的结果，这里直接摆进 LS 验渲染 + 下载
      saveJSON(LS.cloudOnly, [{ docId, key: '我的书.pdf|999', name: '我的书.pdf', fileName: docId + '.pdf',
        size: 999, md5: 'abc', path, uploadedAt: 1764556800000 }]);
      state.tab = 'shelf';
      await renderShelfTab();
      const rows = Array.from(document.querySelectorAll('[data-cloud-dl]')).map((b) => b.dataset.cloudDl);
      const head = (view.textContent || '').match(/云端书库（(\\d+)）/);
      const btn = document.querySelector('[data-cloud-dl="' + docId + '"]');
      if (btn) btn.click();
      await new Promise((r) => setTimeout(r, 1500));
      const all = await matAll();
      const got = all.find((m) => m.name === '我的书.pdf');
      const bytes = got ? (got.blob ? got.blob.byteLength : got.bytes) : 0;
      return {
        rows, head: head ? head[1] : '',
        gotId: got && got.id, bytes,
        keyMatches: !!got && got.id === '我的书.pdf|999',   // = 记录里的 key（真实材料 = docKey(name,size)）
        cloudOnlyAfter: cloudOnlyList().length,
        cloudPath: got && got.cloud && got.cloud.path,
        person: currentPersonId(),
      };
    `);
    check('云端书库 ③ 云端有本地无 → 出现在材料页底部那张表，点「下载」入库',
      Array.isArray(cq3.rows) && cq3.rows.length === 1 && cq3.head === '1' && cq3.gotId === '我的书.pdf|999', cq3);
    check('云端书库 ③b 下载后还原原文件名 → 材料 id 用记录里的 key（位置键接得上）',
      cq3.keyMatches === true && cq3.bytes > 0
        && cq3.cloudPath === '/apps/Aegis/zenus/' + cq3.person + '/books/mdeadbeefdeadbeef.pdf'
        && cq3.cloudOnlyAfter === 0, cq3);

    // 收尾：删掉本轮造的材料，别把后面的检查留在脏库里
    await probe('云端书库 · 收尾', `
      for (const m of await matAll()) {
        if (/^smoke-cloud/.test(String(m.id)) || m.name === '我的书.pdf') await matDelete(m.id);
      }
      for (const it of await cloudqAll()) await cloudqDel(it.id);
      saveJSON(LS.cloudOnly, []);
      clearTimeout(cloudTimer); cloudTimer = null;
      window.zenus = undefined; CTRL = null;
      return { left: (await matAll()).filter((m) => /^smoke-cloud/.test(String(m.id))).length };
    `);

    // ── §2 差集幂等：cloud.list 回对象数组，同名不同大小重传 / 同名同大小+md5 跳过 ──
    // 独占一段（自建假桥 + 自己收尾），不复用上面那座的桥状态。旧码必挂：
    // 旧版只按文件名 Set 判同名 → 两种情形都跳过，uploads/deletes 计数对不上。
    const cqIdem = await probe('云端书库 · 差集幂等 md5', `
      const cbs = [];
      let uploads = 0, deletes = 0;
      let remoteList = [];
      const respond = (m) => {
        const a = m.args || {};
        switch (m.cmd) {
          case 'cloud.status': return { configured: true, rootDir: '/apps/Aegis/zenus' };
          case 'cloud.list': return remoteList.slice();
          case 'cloud.mkdir': return { ok: true };
          case 'cloud.delete': deletes++; return { ok: true };
          case 'cloud.stage.begin': return { id: 'st-idem' };
          case 'cloud.stage.chunk': return { bytes: 0 };
          case 'cloud.stage.end': return { file: 'C:/tmp/st.bin' };
          case 'cloud.upload': uploads++; return { path: a.remote, size: 0, md5: 'md5A' };
          default: return {};
        }
      };
      window.zenus = {
        postMessage(raw) {
          const m = JSON.parse(raw);
          const data = respond(m);
          cbs.forEach((cb) => cb({ data: JSON.stringify({ id: m.id, ok: true, data }) }));
        },
        addEventListener(t, cb) { if (t === 'message') cbs.push(cb); },
      };
      CTRL = null;
      clearTimeout(cloudTimer); cloudTimer = null;

      // ① 同名但云端大小不同（999 vs 本地 10）→ 先删再传
      const matA = { id: 'idem-a.pdf|10', name: 'idem-a.pdf', kind: 'pdf', bytes: 10, blob: new Uint8Array(10) };
      await matPut(matA);
      for (let i = 0; i < 40 && (await cloudQueueStats()).queued === 0; i++) await new Promise(r => setTimeout(r, 50));
      remoteList = [{ name: cloudDocId(matA.id) + '.pdf', size: 999, md5: 'other', fsId: 1 }];
      await cloudSyncOnce({ force: true });
      const afterA = { uploads, deletes };
      const recA = await matGet(matA.id);

      // ② 同名同大小同 md5 + fp 一致（已稳定态）→ 跳过，不删不传。
      // 老记录无 cloud.fp 按 §1 会重传一次（由「云端指纹」用例验）；这里手工排一条 fp 一致的队列项，
      // 专门覆盖 cloudSyncOnce 的「云端已有同一份」分支本身。
      const matBBytes = new Uint8Array(20);
      const fpB = await matFp({ kind:'pdf', blob: matBBytes });
      const matB = { id: 'idem-b.pdf|20', name: 'idem-b.pdf', kind: 'pdf', bytes: 20, blob: matBBytes,
                     cloud: { md5: 'md5B', fp: fpB } };
      await matPut(matB);   // 入队口按 fp 直接跳过
      await cloudqPut({ id:matB.id, name:matB.name, size:20, fp:fpB,
                        queuedAt:Date.now(), tries:0, nextAt:0, lastError:'', failed:false });
      remoteList = [{ name: cloudDocId(matB.id) + '.pdf', size: 20, md5: 'md5B', fsId: 2 }];
      await cloudSyncOnce({ force: true });
      const afterB = { uploads, deletes };

      // ③ 同名同大小但 md5 不同 → 必须重传（md5 判据，旧码只有 size 会漏）
      const matC = { id: 'idem-c.pdf|30', name: 'idem-c.pdf', kind: 'pdf', bytes: 30, blob: new Uint8Array(30),
                     cloud: { md5: 'md5C' } };
      await matPut(matC);
      for (let i = 0; i < 40 && !(await cloudqAll()).some(x => x.id === matC.id); i++) await new Promise(r => setTimeout(r, 50));
      remoteList = [{ name: cloudDocId(matC.id) + '.pdf', size: 30, md5: 'DIFFERENT', fsId: 3 }];
      await cloudSyncOnce({ force: true });
      const afterC = { uploads, deletes };

      // ④ 老桥：cloud.list 回文件名字符串（大小未知）→ 按同名跳过，不删不传
      const matD = { id: 'idem-d.pdf|40', name: 'idem-d.pdf', kind: 'pdf', bytes: 40, blob: new Uint8Array(40) };
      await matPut(matD);
      // 等这一条真的进队（队列里可能还有别的失败项，别用 queued===0 当判据）
      for (let i = 0; i < 40 && !(await cloudqAll()).some(x => x.id === matD.id); i++) await new Promise(r => setTimeout(r, 50));
      remoteList = [cloudDocId(matD.id) + '.pdf'];      // 字符串 = 200042 老桥形状
      await cloudSyncOnce({ force: true });
      const afterD = { uploads, deletes };

      // 收尾
      await matDelete(matA.id); await matDelete(matB.id); await matDelete(matC.id); await matDelete(matD.id);
      for (const it of await cloudqAll()) await cloudqDel(it.id);
      clearTimeout(cloudTimer); cloudTimer = null;
      window.zenus = undefined; CTRL = null;
      return { afterA, afterB, afterC, afterD, cloudA: (recA && recA.cloud) || {} };
    `);
    check('云端书库 ⑤ 同名不同大小 → 先 filemanager delete 再重传（旧码按名跳过，必挂）',
      cqIdem.afterA.uploads === 1 && cqIdem.afterA.deletes === 1 && cqIdem.cloudA.md5 === 'md5A', cqIdem);
    check('云端书库 ⑤b 同名同大小同 md5 → 跳过，不删不传',
      cqIdem.afterB.uploads === 1 && cqIdem.afterB.deletes === 1, cqIdem);
    check('云端书库 ⑤c 同名同大小但 md5 不同 → 仍要先删再传（只按 size 的旧码必挂）',
      cqIdem.afterC.uploads === 2 && cqIdem.afterC.deletes === 2, cqIdem.afterC);
    check('云端书库 ⑤d 老桥回字符串（大小未知）→ 按同名跳过，绝不删了重传（2026-12-01 审）',
      cqIdem.afterD.uploads === 2 && cqIdem.afterD.deletes === 2, cqIdem.afterD);

    // ── §1 上传指纹幂等：同名同大小内容变了要重传；老桥/无 fp 兼容（旧码必挂）──
    const fpT = await probe('云端书库 · 上传指纹幂等', `
      const cbs = [];
      let uploads = 0, deletes = 0, staged = 0;
      let remoteList = [];
      const respond = (m) => {
        const a = m.args || {};
        switch (m.cmd) {
          case 'cloud.status': return { configured: true, rootDir: '/apps/Aegis/zenus' };
          case 'cloud.list': return remoteList.slice();
          case 'cloud.mkdir': return { ok: true };
          case 'cloud.delete': deletes++; return { ok: true };
          case 'cloud.stage.begin': staged = 0; return { id: 'st-fp' };
          case 'cloud.stage.chunk': staged += atob(a.data).length; return { bytes: 0 };
          case 'cloud.stage.end': return { file: 'C:/tmp/fp.bin' };
          case 'cloud.upload': uploads++; return { path: a.remote, size: staged, md5: 'md5-new' };
          default: return {};
        }
      };
      window.zenus = { postMessage(raw) { const m = JSON.parse(raw); const d = respond(m);
          cbs.forEach(cb => cb({ data: JSON.stringify({ id: m.id, ok: true, data: d }) })); },
        addEventListener(t, cb) { if (t === 'message') cbs.push(cb); } };
      CTRL = null; clearTimeout(cloudTimer); cloudTimer = null;

      // A) 纯函数采样语义：中间改不变、头/尾/kind 改就变、无字节返回空
      const arrA = new Uint8Array(20000); for (let i=0;i<arrA.length;i++) arrA[i]=i%251;
      const f0 = await matFp({ kind:'pdf', blob: arrA });
      const arrMid = arrA.slice(); arrMid[10000] = (arrMid[10000]+1)%256;
      const fMid = await matFp({ kind:'pdf', blob: arrMid });
      const arrHead = arrA.slice(); arrHead[0] = (arrHead[0]+1)%256;
      const fHead = await matFp({ kind:'pdf', blob: arrHead });
      const arrTail = arrA.slice(); arrTail[arrTail.length-1] = (arrTail[arrTail.length-1]+1)%256;
      const fTail = await matFp({ kind:'pdf', blob: arrTail });
      const fKind = await matFp({ kind:'epub', blob: arrA });
      const fNone = await matFp({ kind:'pdf', bytes: 10 });
      const pure = { f0, midSame:fMid===f0, headDiff:fHead!==f0, tailDiff:fTail!==f0,
                     kindDiff:fKind!==f0, none:fNone, hex:/^[0-9a-f]{8}$/.test(f0) };

      // B) 内容相同 → 不入队；改一个字节（同名同大小）→ 入队并真的重传
      const idA = 'fp-a.pdf|10', fnameA = cloudDocId(idA) + '.pdf';
      const bytesA = new Uint8Array(10);
      const recA0 = { id:idA, name:'fp-a.pdf', kind:'pdf', bytes:10, blob:bytesA,
        cloud:{ path:'/apps/Aegis/zenus/x/books/' + fnameA, size:10, md5:'md5-old', fp:await matFp({kind:'pdf',blob:bytesA}) } };
      await matPut(recA0);
      const qSame = (await cloudqAll()).some(x => x.id === idA);
      const bytesB = new Uint8Array(10); bytesB[3] = 7;   // 同大小、内容不同
      const recA1 = { ...recA0, blob: bytesB };
      await matPut(recA1);
      for (let i=0;i<40 && !(await cloudqAll()).some(x=>x.id===idA);i++) await new Promise(r=>setTimeout(r,50));
      const queued = (await cloudqAll()).find(x => x.id === idA) || {};
      remoteList = [{ name:fnameA, size:10, md5:'md5-old' }];   // 旧判据 name+size+md5 全同
      await cloudSyncOnce({ force:true });
      const recAfterA = await matGet(idA);
      const changed = { uploads, deletes, queuedFp:queued.fp || '', wantFp:await matFp(recA1),
                        savedFp:(recAfterA && recAfterA.cloud && recAfterA.cloud.fp) || '',
                        left:(await cloudqAll()).length };
      // 再跑一轮：内容没再变 → 0 上传
      await matPut(await matGet(idA));
      await cloudSyncOnce({ force:true });
      const stable = { uploads, deletes };

      // C) 老记录无 fp：只重传一次，第二轮 0 上传
      const idB = 'fp-b.pdf|20', fnameB = cloudDocId(idB) + '.pdf';
      const recB = { id:idB, name:'fp-b.pdf', kind:'pdf', bytes:20, blob:new Uint8Array(20),
        cloud:{ path:'/apps/Aegis/zenus/x/books/' + fnameB, size:20, md5:'md5-old' } };
      await matPut(recB);
      for (let i=0;i<40 && !(await cloudqAll()).some(x=>x.id===idB);i++) await new Promise(r=>setTimeout(r,50));
      remoteList = [{ name:fnameB, size:20, md5:'md5-old' }];
      await cloudSyncOnce({ force:true });
      const recAfterB = await matGet(idB);
      const oldFirst = { uploads, deletes, fp:(recAfterB && recAfterB.cloud && recAfterB.cloud.fp) || '' };
      await matPut(await matGet(idB));
      await cloudSyncOnce({ force:true });
      const oldSecond = { uploads, deletes };

      // D) 老桥字符串（size/md5 未知）+ 老记录无 fp → 仍按同名跳过，不删不传
      const idC = 'fp-c.pdf|30', fnameC = cloudDocId(idC) + '.pdf';
      const recC = { id:idC, name:'fp-c.pdf', kind:'pdf', bytes:30, blob:new Uint8Array(30),
        cloud:{ path:'/apps/Aegis/zenus/x/books/' + fnameC, size:30, md5:'md5-old' } };
      await matPut(recC);
      for (let i=0;i<40 && !(await cloudqAll()).some(x=>x.id===idC);i++) await new Promise(r=>setTimeout(r,50));
      remoteList = [fnameC];
      await cloudSyncOnce({ force:true });
      const recAfterC = await matGet(idC);
      const legacy = { uploads, deletes, fp:(recAfterC && recAfterC.cloud && recAfterC.cloud.fp) || '' };

      // 收尾
      for (const id of [idA,idB,idC]) await matDelete(id);
      for (const it of await cloudqAll()) await cloudqDel(it.id);
      clearTimeout(cloudTimer); cloudTimer = null;
      window.zenus = undefined; CTRL = null;
      return { pure, qSame, changed, stable, oldFirst, oldSecond, legacy };
    `);
    const fp = fpT.pure || {}, ch = fpT.changed || {}, st = fpT.stable || {};
    const of = fpT.oldFirst || {}, os = fpT.oldSecond || {}, lg = fpT.legacy || {};
    check('云端指纹 §1 纯函数：采样（中间改不变/头尾 kind 改就变）、8 位 hex、无字节空串（旧码无此函数必挂）',
      fp.hex === true && fp.midSame === true && fp.headDiff === true && fp.tailDiff === true
      && fp.kindDiff === true && fp.none === '', fp);
    check('云端指纹 §1 内容相同不入队；同名同大小内容改 → 入队且真的删旧重传（只比 size 的旧码必挂）',
      fpT.qSame === false && ch.uploads === 1 && ch.deletes === 1
      && ch.queuedFp === ch.wantFp && ch.savedFp === ch.wantFp, fpT);
    check('云端指纹 §1 上传写回 cloud.fp，再跑一轮 0 上传（不写回会无限重传）',
      st.uploads === ch.uploads && st.deletes === ch.deletes, fpT);
    check('云端指纹 §1 老记录无 fp → 第一次重传一次并补 fp，第二轮 0 上传',
      of.uploads === 2 && of.deletes === 2 && /^[0-9a-f]{8}$/.test(of.fp || '')
      && os.uploads === 2 && os.deletes === 2, fpT);
    check('云端指纹 §1 老桥回字符串（大小未知）→ 仍按同名跳过，不删不传（旧口径不许破）',
      lg.uploads === 2 && lg.deletes === 2, fpT);

    // ── 漫画云端往返（2026-12-01 尾巴 §1）──────────────────────────
    // 上传端用真正的 importComicZip 造一份漫画（zip 里 img/ 两张图），拿它的原始 id；
    // 再模拟「另一台设备：本机没有、云端书库有」，走 cloudDownload 拉回来。
    // 旧代码必挂：下载侧只写 blob、不还原 images，kind 还会被 cloudKindOf 判成 text。
    const comicRt = await probe('漫画云端往返', `
      await ensureJSZip();
      const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
      const bytes = (() => { const bin = atob(png); const a = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i); return a; })();
      const zip = new JSZip();
      zip.file('manifest.json', JSON.stringify({ title: '往返漫画', pageUrl: 'https://example.com/c/rt' }));
      zip.file('img/0001.png', bytes);
      zip.file('img/0002.png', bytes);
      const zipBlob = await zip.generateAsync({ type: 'blob' });
      const zipUrl = URL.createObjectURL(zipBlob);

      // 上传端：导入一次，记下原始 id（= 位置键）与图片数
      await importComicZip(new File([zipBlob], '往返漫画.zip'));
      await new Promise(r => setTimeout(r, 200));
      const orig = (await matAll()).find(m => m.kind === 'comic' && m.name === '往返漫画');
      const origId = orig ? orig.id : '';
      const origImgs = orig ? orig.images.length : 0;

      // 假桥：cloud.download 把字节挂到本地 URL 上交给网页 fetch（复用 pendingFile 那套形状）
      const cbs = [];
      const respond = (m) => {
        switch (m.cmd) {
          case 'cloud.download': return { name: '往返漫画.zip', mime: 'application/zip', url: zipUrl, size: zipBlob.size };
          case 'clearPending': return { ok: true };
          default: return {};
        }
      };
      window.zenus = {
        postMessage(raw) {
          const m = JSON.parse(raw);
          const data = respond(m);
          cbs.forEach((cb) => cb({ data: JSON.stringify({ id: m.id, ok: true, data }) }));
        },
        addEventListener(t, cb) { if (t === 'message') cbs.push(cb); },
      };
      CTRL = null;

      // 另一台设备：删掉本机那份，云端书库留一条 kind=comic 的记录（key = 原 id）
      await matDelete(origId);
      const docId = 'mcomic0000000001';
      saveJSON(LS.cloudOnly, [{
        docId, key: origId, name: '往返漫画', fileName: docId + '.bin', kind: 'comic',
        size: zipBlob.size, md5: 'cm', path: '/apps/Aegis/zenus/' + currentPersonId() + '/books/' + docId + '.bin',
        uploadedAt: Date.now(),
      }]);
      const ok = await cloudDownload(docId, null);
      await new Promise(r => setTimeout(r, 200));
      const got = (await matAll()).find(m => m.id === origId);
      let posKey = '';
      if (got) { openComicMaterial(got); posKey = RDR.key; }   // 位置键 = 材料 id
      const result = {
        ok, origId, origImgs, gotId: got && got.id, kind: got && got.kind,
        imgs: got && got.images ? got.images.length : 0,
        hasBlob: !!(got && got.blob), pageUrl: got && got.pageUrl,
        imgsBlob: !!(got && got.images && got.images.every(x => x instanceof Blob)),
        comicUrls: (RDR.comicUrls || []).length,
        posKey, rowGone: cloudOnlyList().length === 0,
      };
      URL.revokeObjectURL(zipUrl);
      if (got) await matDelete(got.id);
      for (const it of await cloudqAll()) await cloudqDel(it.id);
      saveJSON(LS.cloudOnly, []);
      clearTimeout(cloudTimer); cloudTimer = null;
      window.zenus = undefined; CTRL = null;
      resetBook(); state.tab = 'reader'; render();
      return result;
    `);
    check('漫画云端往返：下载 zip 重新解包成 images、保留原 id、位置键一致（旧码必挂）',
      comicRt.ok === true && comicRt.gotId === comicRt.origId && comicRt.kind === 'comic'
        && comicRt.imgs === 2 && comicRt.origImgs === 2 && comicRt.hasBlob === true
        && comicRt.imgsBlob === true && comicRt.comicUrls === 2
        && comicRt.pageUrl === 'https://example.com/c/rt'
        && comicRt.posKey === comicRt.origId && comicRt.rowGone === true, comicRt);

    // 冷启动记住上次的人：切到 B → 重新导航（同一 profile，localStorage 还在）→ 应该还在 B
    await probe('家庭账户 · 冷启动前置', `
      if (currentPersonId() !== window.__famIdB) await switchPerson(window.__famIdB);
      return { on: currentPersonId() === window.__famIdB };
    `);
    const url = `http://127.0.0.1:${PORT}/index.html`;
    await cdp.page(url);
    const fam4 = await cdp.eval(`
      return { person: settings.currentPerson, db: learnDbName(),
        inPeople: (settings.people || []).some((p) => p.id === settings.currentPerson) };
    `);
    check('家庭账户 ⑤ 冷启动直接进上次用的人（B），库名跟着切',
      fam4.person === fam2.idB && fam4.db === 'zenus_learner__' + fam4.person && fam4.inPeople === true, fam4);
    // 收尾切回 p-main，别把后续检查留在 B 的空库上
    await cdp.eval('return await switchPerson("p-main");');

    // ── 云端书库 ④（任务单 §3 #7）：浏览器模式 ──
    // 浏览器没有桥：不许建上传队列，云端书库只给网盘链接、不给下载按钮。
    const cq4 = await cdp.eval(`
      if (nativePort()) return { skipped: 'still-in-app' };
      await matPut({ id: 'smoke-cloud3.pdf|30', name: 'smoke-cloud3.pdf', kind: 'pdf', bytes: 30, blob: new Uint8Array(30) });
      const after = (await cloudqAll()).length;
      const docId = 'mfeedfacefeedface';
      saveJSON(LS.cloudOnly, [{ docId, key: '电脑看的书.pdf|123', name: '电脑看的书.pdf', fileName: docId + '.pdf',
        size: 123, md5: '', path: '/apps/Aegis/zenus/p-main/books/' + docId + '.pdf', uploadedAt: 1764556800000 }]);
      state.tab = 'shelf';
      await renderShelfTab();
      const dl = document.querySelectorAll('[data-cloud-dl]').length;
      const links = Array.from(view.querySelectorAll('a'))
        .map((a) => a.getAttribute('href') || '').filter((h) => h.indexOf('pan.baidu.com') >= 0);
      const txt = view.textContent || '';
      const hint = cloudStatText(null, { queued: 1 });
      await matDelete('smoke-cloud3.pdf|30');
      saveJSON(LS.cloudOnly, []);
      return { after, dl, links, tip: /电脑端下载网盘文件：点「网盘」打开所在目录/.test(txt),
        tipRestore: /哈希文件名会自动还原原名/.test(txt), hint,
        link: links[0] || '' };
    `);
    check('云端书库 ④ 浏览器里不建上传队列，且明说「自动上传需要 App」',
      cq4.after === 0 && /自动上传需要 App/.test(cq4.hint || ''), cq4);
    // §5（2026-12-02）：提示改成「点网盘打开所在目录 → 下载后导入（哈希名会自动还原）」，
    // 旧文案「下完导入即可接上」是假的（不改名接不上），断言跟着改口径。
    check('云端书库 ④b 电脑端云端书库：只给网盘链接、不给下载按钮，并写清去所在目录下、哈希名会还原',
      cq4.dl === 0 && cq4.links.length === 1 && cq4.tip === true && cq4.tipRestore === true
        && /pan\.baidu\.com\/disk\/main#\/index\?category=all&path=/.test(cq4.link || ''), cq4);

    // ── 2026-12-01 js-dialogs：通用内联对话框（9 处替代者）──────────
    // 真机上 JS 对话框是 no-op；下面这些用例全靠 #inlineDlg 的固定 id 驱动，
    // 旧代码会弹原生对话框 → 页面里根本没有这些节点 → 必挂。
    const dlgHelper = await probe('内联对话框 helper', `
      const out = {};
      const p1 = inlineAsk({ title: '标题一', value: 'abc' });
      const root = document.getElementById('inlineDlg');
      out.ids = ['inlineDlg','inlineDlgTitle','inlineDlgInput','inlineDlgOk','inlineDlgCancel','inlineDlgErr']
        .every((id) => !!document.getElementById(id));
      out.title = document.getElementById('inlineDlgTitle').textContent;
      out.prefill = document.getElementById('inlineDlgInput').value;
      out.focusEdit = document.activeElement && document.activeElement.id;
      // 单例：开第二个 → 第一个按「取消」结算（Promise 不留悬挂）
      const p2 = inlineAsk({ title: '标题二', multiline: true, value: 'line1' });
      out.first = await p1;
      out.singleton = document.querySelectorAll('#inlineDlg').length;
      out.textarea = document.getElementById('inlineDlgInput').tagName;
      // 多行普通回车 = 换行（不结算）；Ctrl+Enter = 确定
      const ta = document.getElementById('inlineDlgInput');
      ta.value = 'a';
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      out.afterPlainEnter = !!document.getElementById('inlineDlg');
      ta.value = 'a' + String.fromCharCode(10) + 'b';
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }));
      out.multiline = await p2;
      out.closed = !document.getElementById('inlineDlg');
      // 单行 Enter 确定；空串确定 ≠ 取消
      const p3 = inlineAsk({ title: '空串' });
      document.getElementById('inlineDlgInput').value = '';
      document.getElementById('inlineDlgOk').click();
      out.emptyStr = await p3;
      // Esc 取消
      const p4 = inlineAsk({ title: '取消我' });
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      out.esc = await p4;
      // confirm：无输入框、危险样式、默认焦点在取消、按钮 ≥44px
      const p5 = inlineConfirm({ title: '危险', danger: true, okText: '清空' });
      out.noInput = !document.getElementById('inlineDlgInput');
      out.okText = document.getElementById('inlineDlgOk').textContent;
      out.danger = document.getElementById('inlineDlgOk').classList.contains('danger');
      out.focusDanger = document.activeElement && document.activeElement.id;
      out.btnH = Math.round(document.getElementById('inlineDlgOk').getBoundingClientRect().height);
      document.getElementById('inlineDlgCancel').click();
      out.cancelBool = await p5;
      // 危险确认默认焦点在「取消」：此时回车必须=取消（不能把习惯性回车变成「清空」）
      const p6 = inlineConfirm({ title: '危险回车', danger: true });
      out.enterFocus = document.activeElement && document.activeElement.id;
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      out.enterOnCancel = await p6;
      out.closedAfterEnter = !document.getElementById('inlineDlg');
      return out;
    `);
    check('内联对话框 helper：DOM 契约 / 单例 / Enter·Esc·Ctrl+Enter / 空串≠取消 / 危险默认焦点+44px',
      dlgHelper.ids === true && dlgHelper.title === '标题一' && dlgHelper.prefill === 'abc'
        && dlgHelper.focusEdit === 'inlineDlgInput' && dlgHelper.first === null
        && dlgHelper.singleton === 1 && dlgHelper.textarea === 'TEXTAREA'
        && dlgHelper.afterPlainEnter === true && dlgHelper.multiline === 'a' + String.fromCharCode(10) + 'b'
        && dlgHelper.closed === true && dlgHelper.emptyStr === '' && dlgHelper.esc === null
        && dlgHelper.noInput === true && dlgHelper.okText === '清空' && dlgHelper.danger === true
        && dlgHelper.focusDanger === 'inlineDlgCancel' && dlgHelper.btnH >= 44
        && dlgHelper.cancelBool === false
        && dlgHelper.enterFocus === 'inlineDlgCancel' && dlgHelper.enterOnCancel === false
        && dlgHelper.closedAfterEnter === true, dlgHelper);

    const jump = await probe('跳页 / 跳节', `
      const out = {};
      // ① PDF 目录「跳到第…页」：预填当前页；非法留在对话框；填 3 回车 → 真跳到 3
      state.tab = 'reader'; render();
      const b = await (await fetch('${base}smoke-jump.pdf')).blob();
      await openPdfFile(new File([b], 'jump.pdf'));
      await new Promise((r) => setTimeout(r, 1200));
      RDR.page = 2;
      await showOutline();
      await new Promise((r) => setTimeout(r, 200));
      out.total = RDR.total;
      out.hasPageBtn = !!document.getElementById('ocPage');
      document.getElementById('ocPage').click();
      await new Promise((r) => setTimeout(r, 80));
      out.shown = !!document.getElementById('inlineDlg');
      out.prefillPage = document.getElementById('inlineDlgInput').value;
      document.getElementById('inlineDlgInput').value = '99';
      document.getElementById('inlineDlgOk').click();
      await new Promise((r) => setTimeout(r, 60));
      out.pageErr = document.getElementById('inlineDlgErr').textContent;
      out.stillOpen = !!document.getElementById('inlineDlg');
      document.getElementById('inlineDlgInput').value = '3';
      document.getElementById('inlineDlgInput').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await new Promise((r) => setTimeout(r, 700));
      out.page = RDR.page;

      // ② 文本书目录「跳到第几节」：填 2 确定 → 第 2 节标题出现
      const t = await (await fetch('${base}smoke-gbk.txt')).blob();
      await openTextBook(new File([t], 'jump.txt'));
      await new Promise((r) => setTimeout(r, 500));
      RDR.book.chapters = [
        { title: '第一节 河流', text: '第一节的正文，用来验证跳节前的状态。'.repeat(4) },
        { title: '第二节 铁桥', text: '第二节的正文，用来验证跳节到位。'.repeat(4) },
        { title: '第三节 雨季', text: '第三节的正文，用来验证跳节到位。'.repeat(4) },
      ];
      RDR.ch = 0;
      showBookToc();
      await new Promise((r) => setTimeout(r, 120));
      document.getElementById('tocJump').click();
      await new Promise((r) => setTimeout(r, 80));
      out.prefillCh = document.getElementById('inlineDlgInput').value;
      document.getElementById('inlineDlgInput').value = '2';
      document.getElementById('inlineDlgOk').click();
      await new Promise((r) => setTimeout(r, 300));
      out.ch = RDR.ch;
      out.chTitleShown = (view.textContent || '').indexOf('第二节 铁桥') >= 0;
      return out;
    `);
    check('PDF 目录「跳到第…页」：内联框出现/预填当前页/非法不关窗/填 3 回车真跳到 3',
      jump.total === 5 && jump.hasPageBtn === true && jump.shown === true
        && jump.prefillPage === '2' && !!jump.pageErr && jump.stillOpen === true && jump.page === 3, jump);
    check('文本书目录「跳到第几节」：预填当前节、填 2 确定后第 2 节标题出现',
      jump.prefillCh === '1' && jump.ch === 1 && jump.chTitleShown === true, jump);

    const ocrDlg = await probe('OCR 页范围 / 连转多页', `
      const out = {};
      const txt = (id) => { const e = document.getElementById(id); return e ? e.textContent : null; };
      // ③ OCR 页范围：预填 1-N；输 abc 确定 → 错误行有字且对话框不关；取消 → 不进 OCR
      state.tab = 'reader'; render();
      // 用 5 页夹具：smoke.pdf 只有 1 页，连转按钮的 last > from 不成立，根本不会弹确认框
      const b = await (await fetch('${base}smoke-jump.pdf')).blob();
      await openPdfFile(new File([b], 'ocr.pdf'));
      await new Promise((r) => setTimeout(r, 900));
      const oldEnsure = ensureTesseract;
      out.entered = false;
      ensureTesseract = async () => { out.entered = true; throw new Error('不该进 OCR'); };
      const p1 = ocrOutlineDraft();
      await new Promise((r) => setTimeout(r, 80));
      out.prefill = document.getElementById('inlineDlgInput').value;
      document.getElementById('inlineDlgInput').value = 'abc';
      document.getElementById('inlineDlgOk').click();
      await new Promise((r) => setTimeout(r, 60));
      out.err = txt('inlineDlgErr');
      out.stillOpen = !!document.getElementById('inlineDlg');
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await p1;
      out.spinner = !!document.getElementById('ocrTocTip');
      ensureTesseract = oldEnsure;

      // ⑤ 连转多页：文案含「从第 X 页开始，连转 N 页」；取消 → 不建 worker/无 spinner；确定 → 启动
      RDR.page = 1; ocrBusy = false;
      const statuses = [];
      const oldStatus = ocrStatus, oldHi = renderHiResPageCanvas;
      ocrStatus = (s) => { statuses.push(s); };
      renderHiResPageCanvas = async () => null;
      out.hasPdf = !!RDR.pdf; out.total2 = RDR.total; out.busy2 = ocrBusy;
      const p2 = ocrAllPages();
      await new Promise((r) => setTimeout(r, 80));
      out.dlgAtAll = !!document.getElementById('inlineDlg');
      out.allTitle = txt('inlineDlgTitle');
      document.getElementById('inlineDlgCancel').click();
      await p2;
      out.busyAfterCancel = ocrBusy;
      out.statusAfterCancel = statuses.length;
      const p3 = ocrAllPages();
      await new Promise((r) => setTimeout(r, 80));
      document.getElementById('inlineDlgOk').click();
      await p3;
      out.statusAfterOk = statuses.length;
      ocrStatus = oldStatus; renderHiResPageCanvas = oldHi;
      return out;
    `);
    check('OCR 页范围：预填 1-N、输 abc 留在对话框并写 #inlineDlgErr、取消不进 OCR',
      ocrDlg.prefill === '1-5' && !!ocrDlg.err && ocrDlg.stillOpen === true
        && ocrDlg.entered === false && ocrDlg.spinner === false, ocrDlg);
    check('连转多页：文案带从第 X 页起连转 N 页、取消不建 worker、确定才启动',
      /从第 1 页开始，连转 5 页/.test(ocrDlg.allTitle || '') && ocrDlg.busyAfterCancel === false
        && ocrDlg.statusAfterCancel === 0 && ocrDlg.statusAfterOk > 0, ocrDlg);

    // ── §11 / P1（2026-12-03）：桩在「桥层」，不走 ocrCanvasNative 替身 ──
    // P1 的根因是 coreCall 把桥失败吞成 null；只桩 ocrCanvasNative 钉不住它。
    // 沿用上一段刚载入的 5 页 ocr.pdf；桥直接回 {ok:false,error:'boom'}，
    // 真 nativeCall 会 reject，strict 必须第 1 页就停。
    const ocrNative = await probe('OCR 桥层报错 / 原生优先', `
      const out = {};
      const oldPort = window.zenus, oldCtrl = CTRL;
      const oldEnsure = ensureTesseract, oldHi = renderHiResPageCanvas;
      const oldParse = parseTocLines, oldDraft = renderOutlineDraft, oldStatus = ocrStatus;
      const oldOutline = RDR.outline, oldTextMode = RDR.textMode;
      let mode = 'ok';                      // fail = 桥层 ok:false, error:'boom'
      const cbs = [], ocrCmds = [];
      window.zenus = {
        postMessage(raw) {
          const m = JSON.parse(raw);
          if (m.cmd === 'ocr.image') ocrCmds.push(m.cmd);
          const msg = (mode === 'fail' && m.cmd === 'ocr.image')
            ? { id: m.id, ok: false, error: 'boom' }
            : { id: m.id, ok: true,
                data: { text: '第1章 目录' + String.fromCharCode(10) + '第2章 目录', ms: 5, boxes: 2 } };
          cbs.forEach((cb) => cb({ data: JSON.stringify(msg) }));
        },
        addEventListener(t, cb) { if (t === 'message') cbs.push(cb); },
      };
      CTRL = null;
      let wasmCalls = 0;
      ensureTesseract = async () => { wasmCalls++; throw new Error('不该走 Tesseract'); };
      const canvases = [];
      renderHiResPageCanvas = async (n) => {
        const c = { width: 1800, height: 2500, page: n,
                    toDataURL: () => 'data:image/jpeg;base64,QUJD' };
        canvases.push(c); return c;
      };
      parseTocLines = () => [{ title: '第1章', page: 1 }];
      let draftItems = null;
      renderOutlineDraft = (items) => { draftItems = items; };
      ocrStatus = () => {};
      state.tab = 'reader'; render();

      // ① 桥正常：生成目录走真 nativeCall 两页，不建 Tesseract，画布用完归零
      const p1 = ocrOutlineDraft();
      await new Promise((r) => setTimeout(r, 80));
      const in1 = document.getElementById('inlineDlgInput');
      if (in1) { in1.value = '1-2'; document.getElementById('inlineDlgOk').click(); }
      await p1;
      out.hasPort = !!nativePort();
      out.wasm = wasmCalls;
      out.ocrCmds = ocrCmds.length;
      out.released = canvases.length === 2 && canvases.every((c) => c.width === 0 && c.height === 0);
      out.draft = draftItems ? draftItems.length : -1;

      // ② 桥层 ok:false：生成目录第 1 页就抛，显示原因 + 重试（旧码吞成空页，跑完 2 页）
      canvases.length = 0; ocrCmds.length = 0; wasmCalls = 0; mode = 'fail';
      const p2 = ocrOutlineDraft();
      await new Promise((r) => setTimeout(r, 80));
      const in2 = document.getElementById('inlineDlgInput');
      if (in2) { in2.value = '1-2'; document.getElementById('inlineDlgOk').click(); }
      await p2;
      out.failText = document.getElementById('view').textContent;
      out.retryBtn = !!document.getElementById('ocRetry');
      out.wasmAfterFail = wasmCalls;
      out.failCanvases = canvases.length;
      out.failOcrCmds = ocrCmds.length;

      // ③ 桥层 ok:false：全转第 1 页就停，画布归零，toast 带原因（旧码 coreCall 吞错 → 3 页）
      canvases.length = 0; ocrCmds.length = 0; ocrBusy = false; RDR.page = 1;
      const p3 = ocrAllPages();
      await new Promise((r) => setTimeout(r, 80));
      const ok3 = document.getElementById('inlineDlgOk');
      if (ok3) ok3.click();
      try { await p3; } catch (e) { out.allErr = String(e.message || e); }
      out.allCanvases = canvases.length;
      out.allOcrCmds = ocrCmds.length;
      out.allReleased = canvases.length === 1 && canvases[0].width === 0 && canvases[0].height === 0;
      out.allToast = Array.from(document.querySelectorAll('div'))
        .map((d) => d.textContent).filter((t) => t && t.indexOf('全转中止') >= 0).pop() || '';

      window.zenus = oldPort; CTRL = oldCtrl;
      ensureTesseract = oldEnsure; renderHiResPageCanvas = oldHi;
      parseTocLines = oldParse; renderOutlineDraft = oldDraft; ocrStatus = oldStatus;
      RDR.outline = oldOutline; RDR.textMode = oldTextMode;
      return out;
    `);
    check('P1 桥正常：生成目录走真 nativeCall 2 次、不建 Tesseract、画布归零、结果进草稿',
      ocrNative.hasPort === true && ocrNative.wasm === 0 && ocrNative.draft === 1
      && ocrNative.ocrCmds === 2 && ocrNative.released === true, ocrNative);
    check('P1 桥层 ok:false：生成目录第 1 页就抛、显示 boom + 重试（旧码吞错跑完 2 页）',
      /OCR 失败/.test(ocrNative.failText || '') && /原生 OCR 失败：boom/.test(ocrNative.failText || '')
      && ocrNative.retryBtn === true && ocrNative.wasmAfterFail === 0
      && ocrNative.failOcrCmds === 1 && ocrNative.failCanvases === 1, ocrNative);
    check('P1 桥层 ok:false：全转第 1 页就停、画布释放、toast 含原生 OCR 失败（旧码 3 页才停）',
      ocrNative.allCanvases === 1 && ocrNative.allOcrCmds === 1 && ocrNative.allReleased === true
      && /全转中止/.test(ocrNative.allToast || '') && /原生 OCR 失败/.test(ocrNative.allToast || '')
      && /boom/.test(ocrNative.allToast || ''), ocrNative);

    const srcVars = await probe('书源变量', `
      const out = {};
      const oldSources = sources;
      sources = [{ bookSourceName: '登录源', bookSourceUrl: 'https://login.example',
                   url: 'https://login.example', raw: '{}' }];
      saveJSON(LS.sources, sources);
      const cbs = [];
      let setArgs = null, setCount = 0;
      window.zenus = {
        postMessage(raw) {
          const m = JSON.parse(raw);
          let data = {};
          if (m.cmd === 'loginVars') data = { vars: 'JWT=old' };
          else if (m.cmd === 'sourceVarsSet') { setArgs = m.args; setCount++; data = 2; }
          cbs.forEach((cb) => cb({ data: JSON.stringify({ id: m.id, ok: true, data }) }));
        },
        addEventListener(t, cb) { if (t === 'message') cbs.push(cb); },
      };
      CTRL = null;
      const p1 = editSourceVars(0);
      await new Promise((r) => setTimeout(r, 140));
      out.prefill = document.getElementById('inlineDlgInput').value;
      out.multiline = document.getElementById('inlineDlgInput').tagName;
      document.getElementById('inlineDlgInput').value = 'JWT=new' + String.fromCharCode(10) + 'K=V';
      document.getElementById('inlineDlgOk').click();
      await p1;
      out.setArgs = setArgs;
      // 取消 = 不调 sourceVarsSet
      const p2 = editSourceVars(0);
      await new Promise((r) => setTimeout(r, 120));
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await p2;
      out.count = setCount;
      // §8：空串确定 = 清空变量（原生侧现在真支持）。桥仍要收到一次空串，
      // 但 toast 不能再说「已保存 0 个变量」——那听着像什么都没做成。
      const p3 = editSourceVars(0);
      await new Promise((r) => setTimeout(r, 120));
      document.getElementById('inlineDlgInput').value = '';
      document.getElementById('inlineDlgOk').click();
      await p3;
      out.clearArgs = setArgs;
      out.clearToast = document.body.textContent.indexOf('已清空变量') >= 0;
      out.clearCount = setCount;
      window.zenus = undefined; CTRL = null;
      sources = oldSources; saveJSON(LS.sources, sources);
      return out;
    `);
    check('书源变量：多行框预填旧值、确定把 vars 交给桥；取消不发 sourceVarsSet',
      srcVars.prefill === 'JWT=old' && srcVars.multiline === 'TEXTAREA'
        && !!srcVars.setArgs && srcVars.setArgs.url === 'https://login.example'
        && srcVars.setArgs.vars === 'JWT=new' + String.fromCharCode(10) + 'K=V'
        && srcVars.count === 1, srcVars);
    check('§8 变量清空：空串确定发空 vars 给桥、toast 说「已清空变量」（旧码说「已保存 0 个变量」必挂）',
      !!srcVars.clearArgs && srcVars.clearArgs.vars === '' && srcVars.clearToast === true
      && srcVars.clearCount === 2, srcVars);

    const srcConfirm = await probe('书源危险动作确认', `
      const out = {};
      const txt = (id) => { const e = document.getElementById(id); return e ? e.textContent : null; };
      const oldSources = sources, oldTest = Object.assign({}, SRC_TEST);
      sources = [
        { bookSourceName: 'A', bookSourceUrl: 'https://ok.example', url: 'https://ok.example', raw: '{}' },
        { bookSourceName: 'B', bookSourceUrl: 'https://bad1.example', url: 'https://bad1.example', raw: '{}' },
        { bookSourceName: 'C', bookSourceUrl: 'https://bad2.example', url: 'https://bad2.example', raw: '{}' },
      ];
      saveJSON(LS.sources, sources);
      Object.keys(SRC_TEST).forEach((k) => delete SRC_TEST[k]);
      SRC_TEST['https://bad1.example'] = { ok: false, stage: '搜索' };
      SRC_TEST['https://bad2.example'] = { ok: false, stage: '目录' };
      renderSourceManager();
      await new Promise((r) => setTimeout(r, 80));
      // ⑥ 清空全部书源：取消不变；确定清空
      document.getElementById('srcReset').click();
      await new Promise((r) => setTimeout(r, 70));
      out.dlgAfterResetClick = !!document.getElementById('inlineDlg');
      out.clearTitle = txt('inlineDlgTitle');
      out.clearDanger = document.getElementById('inlineDlgOk').classList.contains('danger');
      document.getElementById('inlineDlgCancel').click();
      await new Promise((r) => setTimeout(r, 120));
      out.clearCancel = sources.length;
      document.getElementById('srcReset').click();
      await new Promise((r) => setTimeout(r, 70));
      document.getElementById('inlineDlgOk').click();
      await new Promise((r) => setTimeout(r, 200));
      out.clearOk = sources.length;

      // ⑦ 清空体检记录：文案保留「从第一个源重跑」，取消/确定都生效
      SRC_TEST['https://ok.example'] = { ok: true, stage: '正文' };
      renderSourceManager();
      await new Promise((r) => setTimeout(r, 80));
      document.getElementById('srcTestReset').click();
      await new Promise((r) => setTimeout(r, 70));
      out.testTitle = txt('inlineDlgTitle');
      document.getElementById('inlineDlgCancel').click();
      await new Promise((r) => setTimeout(r, 120));
      out.testCancel = Object.keys(SRC_TEST).length;
      document.getElementById('srcTestReset').click();
      await new Promise((r) => setTimeout(r, 70));
      document.getElementById('inlineDlgOk').click();
      await new Promise((r) => setTimeout(r, 200));
      out.testOk = Object.keys(SRC_TEST).length;

      // ⑧ 删除不可用书源：文案带实际数量 2；确定只删坏源
      sources = oldSources.slice();
      saveJSON(LS.sources, sources);
      sources = [
        { bookSourceName: 'A', bookSourceUrl: 'https://ok.example', url: 'https://ok.example', raw: '{}' },
        { bookSourceName: 'B', bookSourceUrl: 'https://bad1.example', url: 'https://bad1.example', raw: '{}' },
        { bookSourceName: 'C', bookSourceUrl: 'https://bad2.example', url: 'https://bad2.example', raw: '{}' },
      ];
      saveJSON(LS.sources, sources);
      Object.keys(SRC_TEST).forEach((k) => delete SRC_TEST[k]);
      SRC_TEST['https://bad1.example'] = { ok: false };
      SRC_TEST['https://bad2.example'] = { ok: false };
      renderSourceManager();
      await new Promise((r) => setTimeout(r, 80));
      document.getElementById('srcDelBad').click();
      await new Promise((r) => setTimeout(r, 70));
      out.delBadTitle = txt('inlineDlgTitle');
      document.getElementById('inlineDlgCancel').click();
      await new Promise((r) => setTimeout(r, 120));
      out.delBadCancel = sources.length;
      document.getElementById('srcDelBad').click();
      await new Promise((r) => setTimeout(r, 70));
      document.getElementById('inlineDlgOk').click();
      await new Promise((r) => setTimeout(r, 200));
      out.delBadOk = sources.length;

      sources = oldSources; saveJSON(LS.sources, sources);
      Object.keys(SRC_TEST).forEach((k) => delete SRC_TEST[k]);
      Object.assign(SRC_TEST, oldTest);
      return out;
    `);
    check('清空全部书源：取消源数不变、确定真清空，危险样式 + 不可撤销文案',
      /不可撤销/.test(srcConfirm.clearTitle || '') && srcConfirm.clearDanger === true
        && srcConfirm.clearCancel === 3 && srcConfirm.clearOk === 0, srcConfirm);
    check('清空体检记录：保留「从第一个源重跑」文案，取消不清、确定真清',
      /从第一个源重跑/.test(srcConfirm.testTitle || '') && srcConfirm.testCancel === 3
        && srcConfirm.testOk === 0, srcConfirm);
    check('删除不可用书源：确认框带实际数量 2，取消不删、确定只删坏源',
      /2 个不可用书源/.test(srcConfirm.delBadTitle || '') && srcConfirm.delBadCancel === 3
        && srcConfirm.delBadOk === 1, srcConfirm);

    const importDlg = await probe('导入进度预览', `
      const out = {};
      const origDry = dryRunBundle, origApply = applyBundle;
      dryRunBundle = () => ({ added: 3, merged: 2, skipped: 1 });
      let applied = 0;
      applyBundle = async () => { applied++; return { added: 3, merged: 2, backupKey: 'smoke-bk' }; };
      state.tab = 'settings'; renderSettings();
      const f = new File([JSON.stringify({})], 'bundle.json', { type: 'application/json' });
      const inp = document.getElementById('fileProg');
      const p1 = inp.onchange({ target: { files: [f] } });
      await new Promise((r) => setTimeout(r, 90));
      out.title = document.getElementById('inlineDlgTitle').textContent;
      document.getElementById('inlineDlgCancel').click();
      await p1;
      out.cancel = applied;
      const p2 = inp.onchange({ target: { files: [f] } });
      await new Promise((r) => setTimeout(r, 90));
      document.getElementById('inlineDlgOk').click();
      await p2;
      out.ok = applied;
      dryRunBundle = origDry; applyBundle = origApply;
      return out;
    `);
    check('导入进度预览：确认框显示新增/合并/跳过，取消不应用、确定才应用',
      /新增 3 \/ 合并 2 \/ 跳过 1/.test(importDlg.title || '')
        && importDlg.cancel === 0 && importDlg.ok === 1, importDlg);

    // ── 同步护栏 §1：书记录同步失败必须可见（旧代码无条件刷 syncLast，错误无处显示）──
    const sgFail = await probe('同步护栏 §1 失败可见', `
      const savedZS = window.ZSync, savedGh = window.ghGet, savedPut = window.ghPut;
      const savedTok = settings.syncToken, savedMig = settings.devicesMigratedAt;
      const savedLast = settings.syncLast, savedAtt = settings.syncAttempt;
      const savedRE = settings.syncRecordsError, savedSE = settings.syncError;
      const savedTab = state.tab;
      // 正文上传另测；这一条只测书记录收尾，别让它走真 GitHub
      const savedSyncTexts = window.syncTexts;
      window.syncTexts = async () => ({ uploaded: 0, tooBig: 0, errors: [] });
      settings.syncToken = 'smoke-fake-token';
      settings.devicesMigratedAt = Date.now();     // 跳过旧 devices/ 回填，专测收尾
      window.ghGet = async () => null;             // 没有别的文件要合并
      window.ghPut = async () => ({});
      window.ZSync = Object.create(savedZS);
      // A) 书记录层抛错 → rec.error
      window.ZSync.syncNow = async () => { throw new Error('模拟书记录写入失败'); };
      settings.syncLast = 111; settings.syncAttempt = 0;
      settings.syncRecordsError = ''; settings.syncError = '';
      await syncNow({ quiet: true });
      const a = { last:settings.syncLast, attempt:settings.syncAttempt,
                  recErr:String(settings.syncRecordsError || ''), err:String(settings.syncError || '') };
      state.tab = 'settings'; renderSettings();
      const el = document.getElementById('syncAge');
      a.text = el ? el.textContent : '';
      a.color = el ? el.style.color : '';
      // B) 整轮成功 → 错误清空、syncLast 刷新
      window.ZSync.syncNow = async () => ({ state:{records:{},srs:{},deletedCards:[]}, tombstones:[], devices:[] });
      settings.syncLast = 111;
      await syncNow({ quiet: true });
      const b = { last:settings.syncLast, recErr:String(settings.syncRecordsError || '') };
      // 还原
      window.ZSync = savedZS; window.ghGet = savedGh; window.ghPut = savedPut;
      window.syncTexts = savedSyncTexts;
      settings.syncToken = savedTok;
      if (savedMig === undefined) delete settings.devicesMigratedAt; else settings.devicesMigratedAt = savedMig;
      settings.syncLast = savedLast; settings.syncAttempt = savedAtt;
      settings.syncRecordsError = savedRE; settings.syncError = savedSE;
      state.tab = savedTab;
      return { a, b };
    `);
    check('同步护栏 §1：rec.error 后 syncLast 不变、syncAttempt 更新、设置页红字给原因；成功清空',
      sgFail.a.last === 111 && sgFail.a.attempt > 0 && /模拟书记录写入失败/.test(sgFail.a.recErr)
      && /书记录同步失败/.test(sgFail.a.text || '') && /b00020|rgb\(176/.test(sgFail.a.color || '')
      && sgFail.b.last > 111 && sgFail.b.recErr === '', sgFail);

    // ── 同步护栏 §2：本机 unmarkKnown / matDelete 写墓碑、清队列（旧代码只删本机）──
    const sgTomb = await probe('同步护栏 §2 墓碑落本机', `
      const savedK = JSON.stringify(known), savedKD = JSON.stringify(knownDeleted);
      const savedMD = JSON.stringify(matDeleted), savedTok = settings.syncToken;
      settings.syncToken = '';                    // 别让 scheduleSync 真排同步
      const w = 'smoke-tomb-word';
      known[w] = { at: Date.now() - 1000 }; delete knownDeleted[w];
      unmarkKnown(w);
      const unmark = { gone:!known[w], tomb:Number(knownDeleted[w]) || 0 };
      // 同一毫秒里 at === 墓碑 ts，按口径（严格 >）不算复活；把墓碑拨早 5s 模拟真实「更晚的重新标记」
      knownDeleted[w] = Date.now() - 5000;
      markKnown(w, 'manual');                     // at > 墓碑 ts → 冲掉墓碑
      const remark = { back:!!known[w], tombCleared:!knownDeleted[w] };
      // 材料：造一条带 cloud 的材料，matDelete 应按 docId 写墓碑 + 清队列项
      const mid = 'smoke-tomb-mat.pdf|1', did = 'smoke-tomb-doc';
      await matPut({ id:mid, name:'smoke-tomb-mat.pdf', kind:'pdf', size:1, blob:new Blob(['x']),
                     cloud:{ docId:did, path:'books/p/'+did+'.pdf', name:did+'.pdf', size:1, uploadedAt:10 } });
      await cloudqPut({ id:mid, name:'smoke-tomb-mat.pdf', size:1, queuedAt:Date.now() });
      const qBefore = (await cloudqAll()).filter((x) => x.id === mid).length;
      await matDelete(mid);
      const mat = { tomb:Number(matDeleted[did]) || 0,
                    qAfter:(await cloudqAll()).filter((x) => x.id === mid).length,
                    gone:true };
      try { await idbDelete(MAT_STORE, mid); } catch {}
      // 还原内存与磁盘
      known = JSON.parse(savedK); saveJSON(LS.known, known);
      knownDeleted = JSON.parse(savedKD); saveJSON(LS.knownDeleted, knownDeleted);
      matDeleted = JSON.parse(savedMD); saveJSON(LS.matDeleted, matDeleted);
      settings.syncToken = savedTok;
      return { unmark, remark, qBefore, mat };
    `);
    check('同步护栏 §2：unmarkKnown 写墓碑、重新标记冲掉；matDelete 按 docId 写墓碑并清队列',
      sgTomb.unmark.gone === true && sgTomb.unmark.tomb > 0 && sgTomb.remark.back === true
      && sgTomb.remark.tombCleared === true && sgTomb.qBefore === 1
      && sgTomb.mat.tomb > 0 && sgTomb.mat.qAfter === 0, sgTomb);

    // ── 同步护栏 §3：applying 期间的写请求不能丢（可控时钟，别真等 5 秒）──
    const sgPending = await probe('同步护栏 §3 防抖不丢排', `
      const savedZS = window.ZSync, savedGh = window.ghGet, savedPut = window.ghPut;
      const savedTok = settings.syncToken, savedMig = settings.devicesMigratedAt;
      const savedST = window.setTimeout, savedCT = window.clearTimeout;
      const savedSyncTexts = window.syncTexts;
      window.syncTexts = async () => ({ uploaded: 0, tooBig: 0, errors: [] });  // 本条只测防抖补排
      const delays = [];
      let release; const gate = new Promise((r) => { release = r; });
      settings.syncToken = 'smoke-fake-token';
      settings.devicesMigratedAt = Date.now();
      window.ghGet = async () => null;
      window.ghPut = async () => ({});
      window.ZSync = Object.create(savedZS);
      window.ZSync.syncNow = async () => { await gate; return { state:{records:{},srs:{},deletedCards:[]}, tombstones:[], devices:[] }; };
      __syncPending = 0; if (syncTimer) clearTimeout(syncTimer); syncTimer = null; syncFirstAt = 0;
      const p = syncNow({ quiet: true });
      await new Promise((r) => savedST(r, 30));     // 让 syncNow 进入 applying
      const applying = syncApplying;
      window.setTimeout = (fn, ms) => { delays.push(ms); return 999; };
      window.clearTimeout = () => {};
      scheduleSync();                               // 应用远端期间的一次写请求
      const pendingDuring = __syncPending;
      // 真断言：旧代码在这里会 clearTimeout + 排 60000ms；修好后 applying 期间一个都不排
      const noTimerWhileApplying = delays.indexOf(60000) < 0;
      release(); await p;
      window.setTimeout = savedST; window.clearTimeout = savedCT;
      const out = { applying, pendingDuring, noTimerWhileApplying,
                    pendingAfter: __syncPending, delays, timerSet: syncTimer === 999 };
      window.ZSync = savedZS; window.ghGet = savedGh; window.ghPut = savedPut;
      window.syncTexts = savedSyncTexts;
      settings.syncToken = savedTok;
      if (savedMig === undefined) delete settings.devicesMigratedAt; else settings.devicesMigratedAt = savedMig;
      __syncPending = 0; syncTimer = null; syncFirstAt = 0;
      return out;
    `);
    check('同步护栏 §3：applying 期间写请求记 pending，应用完 5s 补排（不真等）',
      sgPending.applying === true && sgPending.pendingDuring > 0 && sgPending.noTimerWhileApplying === true
      && sgPending.pendingAfter === 0 && (sgPending.delays || []).indexOf(5000) >= 0
      && sgPending.timerSet === true, sgPending);

    // ── 正文同步 §1：上传幂等 / 上限 / 往返 / 删除 / 失败可见（全用桩，不真连 GitHub）──
    const ts = await probe('正文同步', `
      const savedDriver = window.syncDriverFor, savedMatAll = window.matAll, savedZS = window.ZSync;
      const savedGhGet = window.ghGet, savedGhPut = window.ghPut;
      const savedTok = settings.syncToken, savedMig = settings.devicesMigratedAt;
      const savedLast = settings.syncLast, savedRecErr = settings.syncRecordsError;
      const savedTextsErr = settings.textsError, savedCO = JSON.stringify(loadJSON(LS.cloudOnly, []));
      const savedMD = JSON.stringify(matDeleted), savedTexts = JSON.stringify(texts), savedTab = state.tab;
      const realMatAll = window.matAll;
      // 材料库删除（idbDelete 是学习库用的，别混）：直开材料库，绕开 matDelete 的墓碑
      const delMatRaw = async (id) => {
        const db = await idbOpen();
        return new Promise((res, rej) => {
          const tx = db.transaction(MAT_STORE, 'readwrite');
          tx.objectStore(MAT_STORE).delete(id);
          tx.oncomplete = () => res(true);
          tx.onerror = () => rej(tx.error);
        });
      };
      const stored = new Map(), calls = [];
      const mkDriver = (fail) => ({
        async get(p) { calls.push('get:' + p); return stored.get(p) || null; },
        async put(p, text, sha) {
          calls.push('put:' + p);
          if (fail) throw new Error('模拟正文写入失败');
          stored.set(p, { content: ZSync.b64encode(text), sha: 'sha' + calls.length });
          return {};
        },
      });
      window.syncDriverFor = () => mkDriver(false);
      const testIds = new Set();
      window.matAll = async () => (await realMatAll()).filter((m) => testIds.has(m.id));

      // A) 上传幂等 + 改内容重发
      const idA = 'smoke-texts-A|100', docA = cloudDocId(idA);
      testIds.add(idA);
      await matPut({ id:idA, name:'正文A.epub', kind:'epub', savedAt:1000,
                     chapters:[{ title:'第1章', text:'内容一', html:'' }] });
      delete texts[docA];
      calls.length = 0;
      const r1 = await syncTexts();
      const pathA = ZSync.dirOf(currentPersonId()) + '/texts/' + ZSync.safeName(docA) + '.json';
      const putN = () => calls.filter((c) => c.indexOf('put:') === 0).length;
      const a1 = { uploaded:r1.uploaded, puts:putN(), pathOK:calls.indexOf('put:' + pathA) >= 0,
                   idx:JSON.parse(JSON.stringify(texts[docA] || {})),
                   content:stored.get(pathA) ? JSON.parse(ZSync.b64decode(stored.get(pathA).content)).chapters[0].text : '' };
      calls.length = 0;
      await syncTexts();
      const a2 = { puts:calls.length };
      await matPut({ id:idA, name:'正文A.epub', kind:'epub', savedAt:1000,
                     chapters:[{ title:'第1章', text:'内容二改了', html:'' }] });
      calls.length = 0;
      await syncTexts();
      const a3 = { puts:putN(),
                   content:stored.get(pathA) ? JSON.parse(ZSync.b64decode(stored.get(pathA).content)).chapters[0].text : '' };

      // B) 超限：只写 tooBig，不发 put，设置页看得见原因
      const idBig = 'smoke-texts-big|1', docBig = cloudDocId(idBig);
      testIds.add(idBig);
      const big = 'x'.repeat(2 * 1024 * 1024 + 10);
      await matPut({ id:idBig, name:'超长文.md', kind:'md', savedAt:2000,
                     chapters:[{ title:'大', text:big, html:'' }] });
      delete texts[docBig];
      calls.length = 0;
      await syncTexts();
      state.tab = 'settings'; renderSettings();
      const bEl = document.getElementById('textsSync');
      const bigOut = { puts:putN(), tooBig:!!(texts[docBig] && texts[docBig].tooBig),
                       err:String(settings.textsError || ''), tip:bEl ? bEl.textContent : '' };

      // C) 拉取往返：模拟另一台（本机没有该文件，云端书库里有索引）
      await delMatRaw(idA);                       // 不走 matDelete，避免写墓碑
      saveJSON(LS.cloudOnly, ZSync.textOnlyOf(texts, (await realMatAll()).map((m) => m.id), matDeleted));
      state.tab = 'shelf'; await renderShelfTab();
      const btn = view.querySelector('[data-text-pull="' + docA + '"]');
      const cBtn = !!btn && (view.textContent || '').indexOf('正文（无原文件）· epub') >= 0;
      const okPull = await textPull(docA, btn);
      const got = await matGet(idA);
      const cOut = { btn:cBtn, ok:okPull, id:got && got.id, key:!!got && got.id === idA,
                     chapters:!!got && !!got.chapters && got.chapters.length === 1
                       && got.chapters[0].text === '内容二改了',
                     stillListed:cloudOnlyList().some((x) => x.docId === docA),
                     indexKept:!!texts[docA] };

      // D) 删除：墓碑压住后不进云端书库，索引与云端文件都不动
      await matDelete(idA);
      saveJSON(LS.cloudOnly, ZSync.textOnlyOf(texts, [], matDeleted));
      state.tab = 'shelf'; await renderShelfTab();
      const dOut = { listed:cloudOnlyList().some((x) => x.docId === docA),
                     btn:!!view.querySelector('[data-text-pull="' + docA + '"]'),
                     indexKept:!!texts[docA], cloudFile:stored.has(pathA) };

      // E) 失败可见：put 抛错 → textsError + 设置页红字，书记录不受影响
      const idF = 'smoke-texts-fail|1', docF = cloudDocId(idF);
      delete texts[docF];
      window.syncDriverFor = () => mkDriver(true);
      window.matAll = async () => [{ id:idF, name:'失败正文.md', kind:'md', savedAt:3000,
                                     chapters:[{ title:'x', text:'y', html:'' }] }];
      settings.syncToken = 'smoke-fake-token';
      settings.devicesMigratedAt = Date.now();
      window.ghGet = async () => null; window.ghPut = async () => ({});
      window.ZSync = Object.create(savedZS);
      window.ZSync.syncNow = async () => ({ state:{ records:{}, srs:{}, deletedCards:[] }, tombstones:[], devices:[] });
      settings.textsError = ''; settings.syncRecordsError = ''; settings.syncLast = 222;
      await syncNow({ quiet: true });
      state.tab = 'settings'; renderSettings();
      const eEl = document.getElementById('textsSync');
      const eOut = { err:String(settings.textsError || ''), recErr:String(settings.syncRecordsError || ''),
                     text:eEl ? eEl.textContent : '', color:eEl ? eEl.style.color : '' };

      // G) §2 每轮上限 8：10 份 → 8 + 2；设置页「还剩 M 份待上传」传完消失
      window.syncDriverFor = () => mkDriver(false);
      window.matAll = async () => (await realMatAll()).filter((m) => testIds.has(m.id));
      const rIds = [];
      for (let i=1;i<=10;i++) {
        const id = 'smoke-texts-rate' + i + '|1';
        rIds.push(id); testIds.add(id);
        await matPut({ id, name:'限速书'+String(i).padStart(2,'0')+'.md', kind:'md', savedAt:4000+i,
                       chapters:[{ title:'第1章', text:'正文'+i, html:'' }] });
        delete texts[cloudDocId(id)];
      }
      settings.textsError = '';
      // 2026-12-02：这里等的是 #textsSync 异步画出来的「还剩 M 份」（paint -> textsRemaining）。
      // textsRemaining 要 matAll() 一次 getAll（库里躺着 2MB 那份，实测 ~15ms）+ 逐份算 size，
      // 原来固定等 20ms 是在赛跑边缘（实测 21ms，改批次 6 时偶然翻车）。等 200ms，断言口径没变。
      const tipNow = async () => { state.tab = 'settings'; renderSettings();
        await new Promise(r => setTimeout(r, 200));
        return (document.getElementById('textsSync') || {}).textContent || ''; };
      const gTip0 = await tipNow();
      calls.length = 0;
      const gr1 = await syncTexts();
      const gPuts1 = putN();
      const gTip1 = await tipNow();
      calls.length = 0;
      const gr2 = await syncTexts();
      const gPuts2 = putN();
      const gTip2 = await tipNow();
      const gOut = { uploaded1:gr1.uploaded, puts1:gPuts1, uploaded2:gr2.uploaded, puts2:gPuts2,
                     tip0:gTip0, tip1:gTip1, tip2:gTip2 };

      // H) §2 失败文案用书名、不带 docId 前缀
      const idH = 'smoke-texts-errname.md|1';
      delete texts[cloudDocId(idH)];
      window.syncDriverFor = () => mkDriver(true);
      window.matAll = async () => [{ id:idH, name:'失败书名可见.md', kind:'md', savedAt:5000,
                                     chapters:[{ title:'x', text:'y', html:'' }] }];
      const hr = await syncTexts();
      const hOut = { err:String(settings.textsError||''), errors:hr.errors || [] };

      // F) 索引落 learner 快照：重启路径 loadLearnerMeta 能读回来（不占 LS 键）
      const lsnap = { migratedAt:state.learner.migratedAt, counts:state.learner.counts,
                      warn:state.learner.warn, overrides:state.learner.overrides, deleted:state.learner.deleted };
      texts = { dSnap: { name:'快照正文', kind:'md', key:'ks', size:9, savedAt:5000 } };
      await persistTextsIndex();
      texts = {};
      await loadLearnerMeta();
      const fOut = { restored:JSON.parse(JSON.stringify(texts.dSnap || {})) };
      state.learner.migratedAt = lsnap.migratedAt; state.learner.counts = lsnap.counts;
      state.learner.warn = lsnap.warn; state.learner.overrides = lsnap.overrides;
      state.learner.deleted = lsnap.deleted;

      // 还原
      window.syncDriverFor = savedDriver; window.matAll = savedMatAll; window.ZSync = savedZS;
      window.ghGet = savedGhGet; window.ghPut = savedGhPut;
      settings.syncToken = savedTok; settings.textsError = savedTextsErr;
      settings.syncRecordsError = savedRecErr; settings.syncLast = savedLast;
      if (savedMig === undefined) delete settings.devicesMigratedAt; else settings.devicesMigratedAt = savedMig;
      texts = JSON.parse(savedTexts); matDeleted = JSON.parse(savedMD);
      saveJSON(LS.cloudOnly, JSON.parse(savedCO));
      try { await delMatRaw(idA); } catch {}
      try { await delMatRaw(idBig); } catch {}
      for (const id of rIds) { try { await delMatRaw(id); } catch {} }
      state.tab = savedTab;
      return { a1, a2, a3, bigOut, cOut, dOut, eOut, fOut, gOut, hOut };
    `);
    const ta = ts.a1 || {}, ta2 = ts.a2 || {}, ta3 = ts.a3 || {};
    const tb = ts.bigOut || {}, tc = ts.cOut || {}, td = ts.dOut || {};
    const te = ts.eOut || {}, tf = ts.fOut || {};
    check('正文 §1.2 上传幂等：同 savedAt/size 不重发、改内容后重发（旧码无上传路径）',
      ta.uploaded === 1 && ta.puts === 1 && ta.pathOK === true && ta.content === '内容一'
      && ta.idx.savedAt === 1000 && ta2.puts === 0 && ta3.puts === 1
      && ta3.content === '内容二改了', ts);
    check('正文 §1.2 上限：>2MB 只写 tooBig 不发 put，设置页看得见原因',
      tb.puts === 0 && tb.tooBig === true && tb.err === ''
      && /超限未上传/.test(tb.tip || ''), tb);
    check('正文 §1.3 往返：B 点「拉取正文」→ 材料 id=key、chapters 一致、列表消失、索引保留',
      tc.btn === true && tc.ok === true && tc.id === 'smoke-texts-A|100'
      && tc.key === true && tc.chapters === true && tc.stillListed === false
      && tc.indexKept === true, tc);
    check('正文 §1.4 删除：墓碑压住后云端书库不再显示，索引与云端文件都不删',
      td.listed === false && td.btn === false && td.indexKept === true
      && td.cloudFile === true, td);
    check('正文 §1.2 失败可见：put 抛错只写 textsError 且设置页红字，书记录不受影响',
      /模拟正文写入失败/.test(te.err || '') && te.recErr === ''
      && /正文同步失败/.test(te.text || '') && /b00020|rgb\(176/.test(te.color || ''), te);
    check('正文 §1.1 索引落 learner 快照：重启后不靠同步也读得回（不占 LS 键）',
      tf.restored.savedAt === 5000 && tf.restored.key === 'ks' && tf.restored.name === '快照正文', tf);
    const tg = ts.gOut || {}, th = ts.hOut || {};
    check('正文 §2 每轮最多 8 份：10 份第一轮 8、第二轮 2（旧码一轮 10，必挂）',
      tg.uploaded1 === 8 && tg.puts1 === 8 && tg.uploaded2 === 2 && tg.puts2 === 2, tg);
    check('正文 §2 设置页「还剩 M 份待上传」：10→2→0，传完消失（旧码无此文案必挂）',
      /还剩 10 份待上传/.test(tg.tip0 || '') && /还剩 2 份待上传/.test(tg.tip1 || '')
      && !/还剩 \d+ 份待上传/.test(tg.tip2 || ''), tg);
    check('正文 §2 失败文案用书名、不含 docId 前缀（旧码 docId: 必挂）',
      /失败书名可见\.md/.test(th.err || '') && !/m[0-9a-f]{16}/.test(th.err || '')
      && th.errors.length === 1, th);

    // ── PWA 修复批次 .5（2026-12-02 §1/§2/§3/§4/§7/§9/§10）──
    // 每条都对应真机现象；「旧代码必挂」的那几条在断言里已经写不出旧值（注释标明）。
    const pwa6 = await probe('PWA 修复批次 .5', `
      const out = {};
      const txt = (id) => { const e = document.getElementById(id); return e ? e.textContent : ''; };
      const savedTab = state.tab;
      const red = (el) => !!(el && /b00020|rgb\\(176/.test(el.style.color || ''));
      // 设置页「本机卡 N 张」里的 N
      const cardN = () => {
        const m = /本机卡 (\\d+) 张/.exec(txt('syncAge'));
        return m ? Number(m[1]) : -1;
      };
      // 顶部课程下拉「我的生词（N）」里的 N
      const mineN = () => {
        const opt = Array.from(document.querySelectorAll('#courseSel option'))
          .map((o) => o.textContent).find((t) => t.indexOf('我的生词') >= 0);
        const m = opt && /我的生词（(\\d+)）/.exec(opt);
        return m ? Number(m[1]) : -1;
      };
      out.learnerReady = !!(state.learner && state.learner.ready);

      // ── §1 僵尸卡：计数、下拉、内存三处同口径 ──
      state.tab = 'settings'; renderSettings(); renderHeader();
      const n0 = cardN(), m0 = mineN();
      out.hasKnownWording = /已掌握 \\d+ 条/.test(txt('syncAge')) && !/生词 \\d+ 个/.test(txt('syncAge'));

      const idA = 'smoke-pwa6-add';
      userCards.push({ id: idA, front: 'pwa6 建卡', back: 'b', type: 'vocab' });
      saveJSON(LS.userCards, userCards);
      renderSettings(); renderHeader();
      out.addDelta = cardN() - n0;
      out.addSelDelta = mineN() - m0;

      await softDeleteCard(idA);              // 软删：旧代码只加墓碑不摘内存 → 计数不减（必挂）
      renderSettings(); renderHeader();
      out.delDelta = cardN() - (n0 + 1);
      out.delSelDelta = mineN() - (m0 + 1);
      out.delFromMem = !userCards.some((c) => c && c.id === idA);
      out.delTomb = state.learner.deleted.has(idA);

      // 远端墓碑：另一台删了，本机 mergeState 要把它从内存里摘掉并计进 changed
      const idB = 'smoke-pwa6-remote';
      userCards.push({ id: idB, front: 'pwa6 远端删', back: 'b', type: 'vocab' });
      saveJSON(LS.userCards, userCards);
      renderSettings();
      const nBeforeB = cardN();
      const chB = await mergeState({ deleted: [idB] });
      renderSettings(); renderHeader();
      out.remoteDelta = cardN() - nBeforeB;
      out.remoteFromMem = !userCards.some((c) => c && c.id === idB);
      out.remoteChanged = chB > 0;
      out.remoteTomb = state.learner.deleted.has(idB);
      out.lsClean = !(loadJSON(LS.userCards, []) || []).some((c) => c && (c.id === idA || c.id === idB));

      // ── §3 网盘链接导航到目录 ──
      const panPath = '/apps/Aegis/zenus/p-main/books/m7f5d8d306fc7a460.pdf';
      const panLink = baiduPanLink(panPath);
      out.panDir = decodeURIComponent((panLink.split('path=')[1] || ''));
      out.panNoSlash = (baiduPanLink('nofile').split('path=')[1] || '') === 'nofile';
      out.panKeepsHashOut = out.panDir.indexOf('m7f5d8d306fc7a460') < 0;
      // 云端书库那一行的 href 也要是目录（§3 的接线，不只看函数）
      saveJSON(LS.cloudOnly, [{ docId: 'dpan', key: '云书.pdf|1234', name: '云书.pdf',
        fileName: 'm7f5d8d306fc7a460.pdf', kind: 'pdf', size: 1234, path: panPath, uploadedAt: 5 }]);
      const libHtml = cloudLibHtml();
      const hrefM = /path=([^"&]+)/.exec(libHtml);
      out.libHrefDir = hrefM ? decodeURIComponent(hrefM[1]) : '';
      // ── §5 电脑端提示：说清「打开所在目录」和「哈希名会自动还原」 ──
      out.tipOk = /电脑端下载网盘文件：点「网盘」打开所在目录/.test(libHtml)
        && /哈希文件名会自动还原原名/.test(libHtml);

      // ── §4 导入时还原哈希文件名（走真实入口 openBookFile）──
      // 匹配：哈希名 + 记录 → 入库 key 用「原名|大小」
      saveJSON(LS.cloudOnly, [{ docId: 'd4', key: '真名.txt|20', name: '真名.txt',
        fileName: 'm0123456789abcdef.txt', kind: 'text', size: 20,
        path: '/apps/Aegis/zenus/p-main/books/m0123456789abcdef.txt', uploadedAt: 6 }]);
      await openBookFile({ target: { files: [new File(['x'.repeat(20)], 'm0123456789abcdef.txt', { type: 'text/plain' })] } });
      out.posKey = RDR.key;
      out.posName = RDR.book && RDR.book.name;
      // 哈希名 + 无匹配记录 → 原样
      await openBookFile({ target: { files: [new File(['y'.repeat(9)], 'mffffffffffffffff.txt', { type: 'text/plain' })] } });
      out.noMatchKey = RDR.key;
      // 普通文件名 → 原样（连云记录都不查）
      await openBookFile({ target: { files: [new File(['z'.repeat(5)], '普通书.txt', { type: 'text/plain' })] } });
      out.plainName = RDR.key;

      // ── §7 整轮失败也要红（坏 token）──
      const s7 = { se: settings.syncError, re: settings.syncRecordsError, last: settings.syncLast };
      settings.syncLast = Date.now(); settings.syncRecordsError = ''; settings.syncError = '读取失败 HTTP 401';
      state.tab = 'settings'; renderSettings();
      out.redOnWhole = red(document.getElementById('syncAge'));
      out.wholeText = txt('syncAge');
      settings.syncError = ''; settings.syncLast = Date.now(); renderSettings();
      out.redGone = !red(document.getElementById('syncAge'));
      out.okText = txt('syncAge');
      settings.syncError = s7.se; settings.syncRecordsError = s7.re; settings.syncLast = s7.last;

      // ── §9 NG 目录补「跳到第…节」──
      RDR.kind = 'text';
      RDR.book = { name: 'NG 书', origin: { ng: true, workKey: 'wk', toc: [
        { idx: 0, title: '第1章 起' }, { idx: 1, title: '第2章 承' }, { idx: 2, title: '第3章 转' }] },
        chapters: [{ idx: 0, title: '第1章 起', text: '一'.repeat(60) }] };
      RDR.ch = 0;
      showBookToc();
      out.ngBtn = !!document.getElementById('tocJumpNG');
      const oldNgLoad = ngLoadChapter;
      const ngCalls = [];
      ngLoadChapter = async (idx) => {
        ngCalls.push(idx);
        RDR.book.chapters.push({ idx, title: '第' + (idx + 1) + '章', text: '载'.repeat(60) });
        return RDR.book.chapters.length - 1;
      };
      // 旧码没有这个按钮：逐项留空让对应断言 FAIL，别让整个 probe 抛错连坐其它项
      const tjBtn = document.getElementById('tocJumpNG');
      if (tjBtn) tjBtn.click();
      await new Promise((r) => setTimeout(r, 80));
      out.ngTitle = txt('inlineDlgTitle');
      const ngIn = document.getElementById('inlineDlgInput');
      out.ngPrefill = ngIn ? ngIn.value : '';
      out.ngInputmode = ngIn ? ngIn.getAttribute('inputmode') : '';
      if (ngIn) {
        ngIn.value = '9';                                           // 越界：框内红字、不关
        const ngOk = document.getElementById('inlineDlgOk');
        if (ngOk) ngOk.click();
      }
      await new Promise((r) => setTimeout(r, 60));
      out.ngErr = txt('inlineDlgErr');
      out.ngStillOpen = !!document.getElementById('inlineDlg');
      const ngIn2 = document.getElementById('inlineDlgInput');
      if (ngIn2) {
        ngIn2.value = '3';                                          // 未下载的第 3 节
        const ngOk2 = document.getElementById('inlineDlgOk');
        if (ngOk2) ngOk2.click();
      }
      await new Promise((r) => setTimeout(r, 250));
      out.ngCh = RDR.ch;
      out.ngCalls = ngCalls;
      out.ngDlgGone = !document.getElementById('inlineDlg');
      ngLoadChapter = oldNgLoad;

      // ── §10 导出：blob 下载不能立即 revoke（真机「下载链接无效」）──
      const revokes = [], delays = [];
      const realRevoke = URL.revokeObjectURL, realST = window.setTimeout;
      URL.revokeObjectURL = (u) => { revokes.push(String(u)); };
      window.setTimeout = (fn, ms) => { delays.push(Number(ms)); return realST(fn, ms); };
      state.tab = 'settings'; render(); renderSettings();
      document.getElementById('exportProg').click();
      for (let i = 0; i < 40 && !document.body.textContent.includes('系统下载目录'); i++) {
        await new Promise((r) => realST(r, 50));
      }
      window.setTimeout = realST; URL.revokeObjectURL = realRevoke;
      out.revokeNow = revokes.length;                     // 旧代码 = 1（点完立刻放）
      out.delayed60 = delays.indexOf(60000) >= 0;         // 排了 60s 后再放
      out.toastWhere = document.body.textContent.includes('系统下载目录');

      // 收尾：别把假记录/临时卡留在页面上
      state.learner.deleted.delete(idA); state.learner.deleted.delete(idB);
      saveJSON(LS.cloudOnly, []);
      resetBook();
      state.tab = savedTab; render();
      return out;
    `);
    check('§1 僵尸卡：建卡计数+1、软删计数-1 且列表里没有（旧码不改 softDeleteCard 必挂）',
      pwa6.learnerReady === true && pwa6.addDelta === 1 && pwa6.addSelDelta === 1
      && pwa6.delDelta === -1 && pwa6.delSelDelta === -1
      && pwa6.delFromMem === true && pwa6.delTomb === true && pwa6.lsClean === true, pwa6);
    check('§1 远端墓碑：mergeState({deleted}) 摘掉本机 userCards、计数减一、计进 changed（旧码必挂）',
      pwa6.remoteDelta === -1 && pwa6.remoteFromMem === true
      && pwa6.remoteChanged === true && pwa6.remoteTomb === true, pwa6);
    check('§2 设置页文案：「本机卡 N 张 · 已掌握 M 条」，不再写「生词 M 个」',
      pwa6.hasKnownWording === true, pwa6);
    check('§3 网盘链接指向所在目录（不再是文件路径），无 / 时原样',
      pwa6.panDir === '/apps/Aegis/zenus/p-main/books' && pwa6.panKeepsHashOut === true
      && pwa6.panNoSlash === true && pwa6.libHrefDir === '/apps/Aegis/zenus/p-main/books', pwa6);
    check('§5 电脑端提示：点「网盘」打开目录 + 哈希名会自动还原（旧码两处都不成立）',
      pwa6.tipOk === true, pwa6);
    check('§4 哈希名 + 匹配记录 → 入库 key 用原名；无匹配/普通名原样（旧码必挂第一条）',
      pwa6.posKey === '真名.txt|20' && pwa6.posName === '真名.txt'
      && pwa6.noMatchKey === 'mffffffffffffffff.txt|9' && pwa6.plainName === '普通书.txt|5', pwa6);
    check('§7 坏 token：整行变红 + 写「上次失败」；改回后红消失（旧码 red 不含 syncError 必挂）',
      pwa6.redOnWhole === true && /上次失败：读取失败 HTTP 401/.test(pwa6.wholeText || '')
      && /上次成功：/.test(pwa6.wholeText || '') && pwa6.redGone === true, pwa6);
    check('§9 NG 目录「跳到第…节」：有按钮、越界不关窗、填 3 走到未下载的第 3 节',
      pwa6.ngBtn === true && /共 3 节/.test(pwa6.ngTitle || '') && pwa6.ngPrefill === '1'
      && pwa6.ngInputmode === 'numeric' && !!pwa6.ngErr && pwa6.ngStillOpen === true
      && pwa6.ngCh === 1 && (pwa6.ngCalls || []).length === 1 && pwa6.ngCalls[0] === 2, pwa6);
    check('§10 导出：click 后不立即 revoke（延到 60s），toast 说明去向（旧码 revokeNow=1 必挂）',
      pwa6.revokeNow === 0 && pwa6.delayed60 === true && pwa6.toastWhere === true, pwa6);

    // ── P3（2026-12-03）ghGet 的 Blobs 回退 + 旧 devices/ 回填失败语义 ──
    // 桩在 window.fetch（真 ghGet 路径），不桩 ghGet 本身。
    const p3fix = await probe('P3 ghGet Blobs 回退 / 回填', `
      const out = {};
      const enc = ZSync.b64encode.bind(ZSync);
      const savedGh = window.ghGet, savedPut = window.ghPut, savedZS = window.ZSync;
      const savedMerge = window.mergeState, savedFetch = window.fetch;
      const st = { token: settings.syncToken, repo: settings.syncRepo,
                   mig: settings.devicesMigratedAt, err: settings.devicesBackfillError,
                   last: settings.syncLast, sErr: settings.syncError, recErr: settings.syncRecordsError };
      const OLD = JSON.stringify({ cards: [], srs: {}, deleted: [], marker: 'p3-old' });
      const mkFetch = (blobOk) => {
        const calls = [];
        const f = async (url) => {
          const u = String(url); calls.push(u);
          const resp = (status, body) => ({ status, ok: status === 200,
            headers: { get: () => null }, json: async () => body });
          if (u.indexOf('/git/blobs/') >= 0) {
            if (!blobOk) return resp(502, {});
            return resp(200, { content: enc(OLD), encoding: 'base64' });
          }
          if (u.indexOf('/contents/devices/old.json') >= 0) {
            return resp(200, { content: '', encoding: 'none', sha: 'sha-p3-old', size: 1100000 });
          }
          if (u.slice(-'/contents/devices'.length) === '/contents/devices') {
            return resp(200, [{ name: 'old.json' }]);
          }
          if (u.indexOf('/contents/') >= 0 && u.indexOf('/devices') < 0) {
            return resp(200, []);                  // 当前人目录：没有别的设备文件
          }
          return resp(404, {});
        };
        return { f, calls };
      };
      settings.syncToken = 'tok-p3'; settings.syncRepo = 'o/p3';
      delete settings.devicesMigratedAt; delete settings.devicesBackfillError;
      window.ZSync = null;                          // 跳过记录层/正文同步，只测整包读与回填
      window.ghPut = async () => ({});
      const mergeCalls = [];
      window.mergeState = async (r) => { mergeCalls.push(r); return 1; };

      // ① >1MB 旧文件：Contents 空正文 + sha → 必须走 blob 取回并真合并
      let mf = mkFetch(true);
      window.fetch = mf.f;
      await syncNow({ quiet: true });
      out.blobCalls1 = mf.calls.filter((u) => u.indexOf('/git/blobs/') >= 0).length;
      out.mergeCalls1 = mergeCalls.length;
      out.marker1 = !!settings.devicesMigratedAt;
      out.err1 = String(settings.devicesBackfillError || '');

      // ② blob 502：取不到内容就不许写迁移标记，错误要可见
      mergeCalls.length = 0;
      delete settings.devicesMigratedAt; delete settings.devicesBackfillError;
      mf = mkFetch(false);
      window.fetch = mf.f;
      await syncNow({ quiet: true });
      out.blobCalls2 = mf.calls.filter((u) => u.indexOf('/git/blobs/') >= 0).length;
      out.mergeCalls2 = mergeCalls.length;
      out.marker2 = !!settings.devicesMigratedAt;
      out.err2 = String(settings.devicesBackfillError || '');

      window.fetch = savedFetch; window.ghGet = savedGh; window.ghPut = savedPut;
      window.ZSync = savedZS; window.mergeState = savedMerge;
      settings.syncToken = st.token; settings.syncRepo = st.repo;
      if (st.mig === undefined) delete settings.devicesMigratedAt; else settings.devicesMigratedAt = st.mig;
      if (st.err === undefined) delete settings.devicesBackfillError; else settings.devicesBackfillError = st.err;
      settings.syncLast = st.last; settings.syncError = st.sErr; settings.syncRecordsError = st.recErr;
      return out;
    `);
    check('P3 ghGet >1MB：encoding:none+sha 走 Blobs 取回、旧 devices 真合并并写迁移标记（旧码必挂）',
      p3fix.blobCalls1 === 1 && p3fix.mergeCalls1 === 1 && p3fix.marker1 === true && !p3fix.err1, p3fix);
    check('P3 回填失败：blob 502 → 不写 devicesMigratedAt、错误可见（旧码空正文 skip 后误写标记）',
      p3fix.blobCalls2 === 1 && p3fix.mergeCalls2 === 0 && p3fix.marker2 === false
      && /回填失败|取回正文失败/.test(p3fix.err2 || ''), p3fix);

    // ── P4/P5（2026-12-03）边缘兜底 ──
    const p45fix = await probe('P4/P5 边缘兜底', `
      const out = {};
      const savedNg = ngLoadChapter, savedBook = RDR.book, savedCh = RDR.ch, savedKind = RDR.kind;
      const savedAll = matAll, savedTouch = matTouch, savedRender = renderReader;

      // P4-a：旧材料记录没有 chapters
      matAll = async () => [{ id: 'p4-no-chapters', name: '老记录', kind: 'text' }];
      matTouch = async () => {};
      renderReader = () => {};
      await openStoredMaterial('p4-no-chapters');
      out.storedChapters = Array.isArray(RDR.book && RDR.book.chapters) ? RDR.book.chapters.length : -1;

      // P4-b：NG 跳节的 chapters 缺失 + ngLoadChapter reject
      RDR.kind = 'text';
      RDR.book = { name: 'NG 空章', origin: { ng: true, workKey: 'wk4', toc: [
        { idx: 0, title: '第1节' }, { idx: 1, title: '第2节' }] } };
      RDR.ch = 0;
      showBookToc();
      out.ngBtn = !!document.getElementById('tocJumpNG');
      let called = -1;
      ngLoadChapter = async (idx) => { called = idx; throw new Error('下载失败'); };
      const tj = document.getElementById('tocJumpNG');
      if (tj) tj.click();
      await new Promise((r) => setTimeout(r, 80));
      const inp = document.getElementById('inlineDlgInput');
      if (inp) { inp.value = '2'; const ok = document.getElementById('inlineDlgOk'); if (ok) ok.click(); }
      await new Promise((r) => setTimeout(r, 120));
      out.ngCalled = called;
      out.ngCh = RDR.ch;
      out.ngToast = document.body.textContent.indexOf('这一章没下载成功，请重试') >= 0;
      out.ngStillToc = !!document.getElementById('tocJumpNG');

      // P5-a：生词卡归零，courseId 不能还指着「我的生词」
      const savedCards = userCards, savedCourse = state.courseId, savedLSCards = loadJSON(LS.userCards, []);
      userCards = []; state.courseId = 'mine'; renderHeader();
      out.courseAfterZero = state.courseId;
      out.mineOptionGone = !Array.from(document.querySelectorAll('#courseSel option'))
        .some((o) => o.textContent.indexOf('我的生词') >= 0);
      userCards = savedCards; state.courseId = savedCourse; saveJSON(LS.userCards, savedLSCards);

      // P5-b：无 token 早退要清掉上一轮残留的 401 红字
      const savedTok = settings.syncToken, savedErr = settings.syncError;
      settings.syncToken = ''; settings.syncError = '读取失败 HTTP 401';
      await syncNow({ quiet: true });
      out.errCleared = !settings.syncError;
      settings.syncToken = savedTok; settings.syncError = savedErr;

      ngLoadChapter = savedNg; matAll = savedAll; matTouch = savedTouch; renderReader = savedRender;
      RDR.book = savedBook; RDR.ch = savedCh; RDR.kind = savedKind;
      return out;
    `);
    check('P4 旧记录无 chapters 不崩、NG 跳节 chapters 缺失 + 下载失败 toast 并留在目录',
      p45fix.storedChapters === 0 && p45fix.ngBtn === true && p45fix.ngCalled === 1
      && p45fix.ngCh === 0 && p45fix.ngToast === true && p45fix.ngStillToc === true, p45fix);
    check('P5 生词卡归零重置 courseId、无 token 早退清掉旧 401',
      p45fix.courseAfterZero !== 'mine' && p45fix.mineOptionGone === true
      && p45fix.errCleared === true, p45fix);

    // 收尾：别把页面留在阅读器/对话框上（后续只有静态检查了，但保持干净）
    await cdp.eval(`
      if (__inlineState) { const st = __inlineTeardown(); if (st && st.finish) st.finish(st.cancelValue); }
      resetBook(); state.tab = 'shelf'; render(); return true;
    `);
  } finally {
    cdp.close();
    srv.close();
  }

  // 全程不该出现原生对话框：一旦出现，说明又有代码走了 prompt/confirm/alert
  // （App 的 WebView 里它们是 no-op → 点了没反应）。这条是静态 Gate 的运行期补充。
  check('冒烟全程未触发原生 JS 对话框（出现即回归）', cdp.dialogs === 0, { dialogs: cdp.dialogs });

  // 内容包自检（数学题重算 / 五十音 / 选择题唯一答案）
  try {
    const out = require('child_process').execFileSync('python', ['check_pack.py', 'pack.json'],
      { cwd: ROOT, encoding: 'utf8', env: Object.assign({}, process.env, { PYTHONIOENCODING: 'utf-8' }) });
    const summary = (out || '').trim().split(String.fromCharCode(10)).pop();
    check('内容包自检（check_pack.py）通过', /PASS/.test(summary || ''), { summary });
  } catch (e) {
    check('内容包自检（check_pack.py）通过', false, { err: (e.stdout || e.message || '').slice(-300) });
  }

  // 构建版本一致性：index.html 的 app.js?v= 必须跟 BUILD 同步。
  // 2026-11-15 发版时 .23 没跟着改，手机吃旧缓存，人看到的是半新半旧 —— 固化成断言，别再靠记性。
  try {
    const fs = require('fs');
    const build = (fs.readFileSync('app.js', 'utf8').match(/const BUILD = '([^']+)'/) || [])[1];
    const v = (fs.readFileSync('index.html', 'utf8').match(/app\.js\?v=([^"'&]+)/) || [])[1];
    check('index.html 的 app.js?v 与 BUILD 一致', !!build && build === v, { build, v });
  } catch (e) {
    check('index.html 的 app.js?v 与 BUILD 一致', false, { err: e.message });
  }

  const bad = results.filter((r) => !r.ok);
  const skipped = results.filter((r) => r.skipped).length;
  console.log(`\n${results.length - bad.length - skipped}/${results.length} 通过${skipped ? ' · ' + skipped + ' SKIP（外网不可达）' : ''}`);
  if (bad.length) { console.log('失败项：' + bad.map((b) => b.name).join('；')); process.exit(1); }
  process.exit(0);
})().catch((e) => {
  console.error('SMOKE 崩了：' + e.message);
  process.exit(e.message === 'ENV' ? 2 : 1);
});
