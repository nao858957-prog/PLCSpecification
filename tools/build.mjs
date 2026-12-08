#!/usr/bin/env node
// 仕様書ビルダー
//   src/ に置いた Markdown / CSV を spec.config.json の章立てに従って統合し、
//   dist/<outName>.html（単体で閲覧可能）と dist/<outName>.pdf を出力する。
//   - ```mermaid ブロックは SVG 図に変換（ブラウザ不要で閲覧・印刷可能）
//   - CSV は表に変換し、区分列やデバイス種別ごとの点数を円グラフで自動集計
//   - 本文中のデバイス番号（X10, M100, DO[1] など）は一覧表へのリンク＋ツールチップ付きに
//
// 使い方: node tools/build.mjs [--src DIR] [--no-pdf]

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { Marked, Renderer } from 'marked';
import iconv from 'iconv-lite';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const argVal = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };

const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'spec.config.json'), 'utf8'));
const SRC = path.resolve(ROOT, argVal('--src') || config.sourceDir || 'src');
const OUT = path.resolve(ROOT, argVal('--out') || config.outDir || 'dist');
const OUTNAME = config.outName || 'spec';
const WANT_PDF = !args.includes('--no-pdf');

// ---------------------------------------------------------------- utilities
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const warn = (m) => console.warn('  ⚠ ' + m);

/** UTF-8（BOM 有無）→ だめなら Shift_JIS(CP932) で読む */
function readText(file) {
  const buf = fs.readFileSync(file);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf).replace(/^﻿/, '');
  } catch {
    return iconv.decode(buf, 'cp932');
  }
}

/** RFC4180 準拠の CSV パーサ（引用符内の改行・カンマ対応、区切りは , またはタブ自動判定） */
function parseCSV(text) {
  const firstLine = text.split(/\r?\n/, 1)[0];
  const delim = (firstLine.match(/\t/g) || []).length > (firstLine.match(/,/g) || []).length ? '\t' : ',';
  const rows = []; let row = []; let f = ''; let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; }
      else f += c;
    } else if (c === '"' && f === '') q = true;
    else if (c === delim) { row.push(f); f = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(f); rows.push(row); row = []; f = '';
    } else f += c;
  }
  if (f !== '' || row.length) { row.push(f); rows.push(row); }
  return rows.filter((r) => r.some((v) => v.trim() !== '')).map((r) => r.map((v) => v.trim()));
}

// ---------------------------------------------------------------- device index
// PLC/ロボットのデバイス表記: X10, Y1A, M100, D200, T5, C3, SM400, DM100, MR1000, DO[1], R[10], GI[3] ...
const DEVICE_RE = /^[A-Z]{1,3}\[?\d[0-9A-F]*(?:\.[0-9A-F]+)?\]?$/;
const DEVICE_IN_TEXT = /(?<![A-Za-z0-9_\[\]#\/.-])([A-Z]{1,3}\[?\d[0-9A-F]*(?:\.[0-9A-F]+)?\]?)(?![A-Za-z0-9_\[])/g;
const devKey = (s) => s.toUpperCase();
const devId = (s) => 'dev-' + devKey(s).replace(/[^A-Z0-9]/g, (c) => '_' + c.charCodeAt(0).toString(16));
const deviceIndex = new Map(); // key -> { label, comment, table }

const COMMENT_HDR = /コメント|名称|信号名|内容|用途|説明|機能|Comment|Name|Description/i;
const CATEGORY_HDR = /区分|種別|種類|分類|カテゴリ|入出力|^I\/?O$|方向|ユニット|工程|系統|ステーション|タイプ|Type|Category|Unit/i;

function analyseTable(header, body) {
  const colScore = header.map((_, c) => {
    const vals = body.map((r) => r[c] || '').filter(Boolean);
    if (!vals.length) return 0;
    return vals.filter((v) => DEVICE_RE.test(v.toUpperCase())).length / vals.length;
  });
  const addrCols = colScore.map((s, i) => [s, i]).filter(([s]) => s >= 0.6).map(([, i]) => i);
  let commentCol = header.findIndex((h, i) => COMMENT_HDR.test(h) && !addrCols.includes(i));
  if (commentCol < 0) commentCol = header.findIndex((_, i) => !addrCols.includes(i));
  return { addrCols, commentCol };
}

// ---------------------------------------------------------------- mermaid collection
const diagrams = []; // { code, title }
function mermaidPlaceholder(code, title = '') {
  diagrams.push({ code: code.trim(), title });
  return `<!--MERMAID:${diagrams.length - 1}-->`;
}

// ---------------------------------------------------------------- numbering / toc
const toc = []; // { level, num, text, id }
let counters = [0, 0, 0, 0, 0];
function nextNumber(level) { // level 1..4
  counters[level - 1]++;
  for (let i = level; i < counters.length; i++) counters[i] = 0;
  return counters.slice(0, level).join('.');
}
function addHeading(level, text, { numbered = true, html } = {}) {
  let num = '';
  if (numbered && level <= 4) num = level === 1 ? `第${nextNumber(1)}章` : nextNumber(level);
  const id = 'sec-' + (toc.length + 1);
  if (level <= 3) toc.push({ level, num, text, id });
  return `<h${level} id="${id}">${num ? `<span class="num">${num}</span>` : ''}${html ?? esc(text)}</h${level}>`;
}

// ---------------------------------------------------------------- markdown
function renderMarkdown(md, srcFile, { dropTitle }) {
  const marked = new Marked({ gfm: true, breaks: false });
  let tokens = marked.lexer(md);
  const heads = tokens.filter((t) => t.type === 'heading');
  if (dropTitle && heads.length && heads[0].depth === 1 && heads.filter((h) => h.depth === 1).length === 1) {
    tokens = tokens.filter((t) => t !== heads[0]);
  }
  const minDepth = Math.min(...tokens.filter((t) => t.type === 'heading').map((t) => t.depth), 9);
  const shift = 2 - (minDepth === 9 ? 2 : minDepth);
  const baseDir = path.dirname(srcFile);

  marked.use({
    renderer: {
      code({ text, lang }) {
        if ((lang || '').trim().toLowerCase() === 'mermaid') return mermaidPlaceholder(text);
        return `<pre><code class="lang-${esc(lang || '')}">${esc(text)}</code></pre>`;
      },
      heading({ tokens: tk, depth }) {
        const level = Math.min(depth + shift, 6);
        const inner = this.parser.parseInline(tk);
        const plain = inner.replace(/<[^>]+>/g, '');
        return addHeading(level, plain, { html: inner });
      },
      image({ href, title, text }) {
        let src = href;
        const p = path.resolve(baseDir, decodeURI(href || ''));
        if (href && !/^(https?:|data:)/.test(href) && fs.existsSync(p)) {
          const ext = path.extname(p).slice(1).toLowerCase();
          const mime = ext === 'svg' ? 'image/svg+xml' : `image/${ext === 'jpg' ? 'jpeg' : ext}`;
          src = `data:${mime};base64,${fs.readFileSync(p).toString('base64')}`;
        }
        return `<figure class="img"><img src="${esc(src)}" alt="${esc(text)}"${title ? ` title="${esc(title)}"` : ''}>${text ? `<figcaption>${esc(text)}</figcaption>` : ''}</figure>`;
      },
      table(token) {
        // 既定のテーブル出力をラップして横スクロール可能に
        const html = Renderer.prototype.table.call(this, token);
        return `<div class="tbl-wrap">${html}</div>`;
      },
    },
  });
  return marked.parser(tokens);
}

// ---------------------------------------------------------------- csv
function renderCSV(file, title) {
  const rows = parseCSV(readText(file));
  if (!rows.length) return `<p class="missing">（データなし）</p>`;
  const width = Math.max(...rows.map((r) => r.length));
  const header = rows[0].concat(Array(width - rows[0].length).fill(''));
  const body = rows.slice(1).map((r) => r.concat(Array(width - r.length).fill('')));
  const { addrCols, commentCol } = analyseTable(header, body);

  // デバイス索引へ登録
  for (const r of body) for (const c of addrCols) {
    const k = devKey(r[c]);
    if (!DEVICE_RE.test(k) || deviceIndex.has(k)) continue;
    deviceIndex.set(k, { label: r[c], comment: commentCol >= 0 ? r[commentCol] : '', table: title });
  }

  // 自動集計図
  const charts = [];
  const pie = (t, counts) => {
    const entries = [...counts].sort((a, b) => b[1] - a[1]);
    return mermaidPlaceholder(`pie showData\n  title ${t}\n` + entries.map(([k, v]) => `  "${k.replace(/"/g, "'")}" : ${v}`).join('\n'), t);
  };
  if (addrCols.length) {
    const counts = new Map();
    for (const r of body) {
      const m = (r[addrCols[0]] || '').toUpperCase().match(/^[A-Z]+/);
      if (m) counts.set(m[0], (counts.get(m[0]) || 0) + 1);
    }
    if (counts.size >= 2) charts.push(pie(`デバイス種別ごとの点数（${header[addrCols[0]]}）`, counts));
  }
  header.forEach((h, c) => {
    if (charts.length >= 3 || !CATEGORY_HDR.test(h) || addrCols.includes(c)) return;
    const counts = new Map();
    for (const r of body) { const v = r[c] || '（空欄）'; counts.set(v, (counts.get(v) || 0) + 1); }
    if (counts.size >= 2 && counts.size <= 12) charts.push(pie(`${h}ごとの点数`, counts));
  });

  const fid = 'tbl-' + Math.random().toString(36).slice(2, 8);
  const thead = `<tr>${header.map((h) => `<th>${esc(h)}</th>`).join('')}</tr>`;
  const anchored = new Set();
  const tbody = body.map((r) => `<tr>${r.map((v, c) => {
    const cell = esc(v).replace(/\n/g, '<br>');
    const k = devKey(v);
    if (addrCols.includes(c) && DEVICE_RE.test(k) && deviceIndex.get(k)?.table === title && !anchored.has(k)) {
      anchored.add(k);
      return `<td><span class="anchor" id="${devId(k)}">${cell}</span></td>`;
    }
    return `<td>${cell}</td>`;
  }).join('')}</tr>`).join('\n');

  return `
<div class="csv-meta">
  <span class="badge">データ件数 ${body.length} 件</span>
  <span class="badge src">出典: ${esc(path.basename(file))}</span>
</div>
${charts.length ? `<div class="chart-row">${charts.join('')}</div>` : ''}
<div class="tbl-tools screen-only"><input type="search" placeholder="この表を絞り込み（例: 非常停止, X1）" data-filter="${fid}"><span class="hit"></span></div>
<div class="tbl-wrap data"><table class="data" id="${fid}"><thead>${thead}</thead><tbody>${tbody}</tbody></table></div>`;
}

// ---------------------------------------------------------------- device linking in prose
function linkDevices(html) {
  if (!deviceIndex.size) return html;
  const parts = html.split(/(<[^>]+>|<!--[\s\S]*?-->)/);
  const skipStack = [];
  const SKIP = /^(pre|code|a|svg|h[1-6]|script|style|th)$/;
  return parts.map((p) => {
    if (p.startsWith('<')) {
      const m = p.match(/^<(\/?)([a-zA-Z0-9]+)/);
      if (m && SKIP.test(m[2].toLowerCase()) && !p.endsWith('/>')) {
        if (m[1]) skipStack.pop(); else skipStack.push(m[2]);
      }
      return p;
    }
    if (skipStack.length) return p;
    return p.replace(DEVICE_IN_TEXT, (all, d) => {
      const info = deviceIndex.get(devKey(d.replace(/&amp;/g, '&')));
      if (!info) return all;
      const tip = `${info.label}：${info.comment || '（コメントなし）'}〔${info.table}〕`;
      return `<a class="dev" href="#${devId(d)}" data-tip="${esc(tip)}">${d}</a>`;
    });
  }).join('');
}

// ---------------------------------------------------------------- mermaid → svg
async function renderDiagrams() {
  if (!diagrams.length) return [];
  let chromium;
  try { ({ chromium } = require('playwright')); } catch {
    warn('playwright が見つからないため、図はブラウザ表示時に描画されます（PDF には図が出ません）');
    return null;
  }
  const browser = await chromium.launch();
  const page = await browser.newPage();
  await page.setContent(`<!doctype html><html><head><meta charset="utf-8"></head><body></body></html>`);
  await page.addScriptTag({ path: require.resolve('mermaid/dist/mermaid.min.js') });
  const results = await page.evaluate(async (list) => {
    mermaid.initialize({
      startOnLoad: false, theme: 'default', securityLevel: 'loose',
      fontFamily: '"IPAGothic","Noto Sans JP","Yu Gothic","Meiryo",sans-serif',
      htmlLabels: false, flowchart: { htmlLabels: false, curve: 'basis' },
      themeVariables: {
        fontSize: '14px',
        // 円グラフは識別しやすい配色に
        pie1: '#3b6fd8', pie2: '#f28e2b', pie3: '#59a14f', pie4: '#e15759', pie5: '#76b7b2', pie6: '#edc948',
        pie7: '#b07aa1', pie8: '#ff9da7', pie9: '#9c755f', pie10: '#bab0ac', pie11: '#86bcb6', pie12: '#d4a6c8',
        pieStrokeColor: '#ffffff', pieOuterStrokeColor: '#cccccc', pieSectionTextColor: '#ffffff',
        pieTitleTextSize: '18px', pieLegendTextSize: '15px', pieSectionTextSize: '14px',
      },
    });
    const out = [];
    for (let i = 0; i < list.length; i++) {
      try {
        const { svg } = await mermaid.render('mmd' + i, list[i]);
        out.push({ svg });
      } catch (e) {
        document.querySelectorAll('[id^="dmmd"]').forEach((n) => n.remove());
        out.push({ error: String(e?.message || e) });
      }
    }
    return out;
  }, diagrams.map((d) => d.code));
  await browser.close();
  return results;
}

// ---------------------------------------------------------------- build
async function main() {
  console.log(`▶ 入力: ${path.relative(ROOT, SRC) || '.'}  出力: ${path.relative(ROOT, OUT)}`);
  const status = []; // ファイル格納状況
  let chaptersHtml = '';

  // 序章: 本書について（文書構成図）
  let intro = addHeading(1, '本書について', { numbered: false });
  intro += `<p>本書は、PLC プログラム・タッチパネル画面・ロボットプログラムから抽出した情報を統合した設備仕様書です。各章と抽出元データの関係を下図に示します。</p>`;
  const structLines = ['flowchart LR'];
  structLines.push('  P["PLC プログラム"]', '  H["タッチパネル"]', '  R["ロボット"]');
  structLines.push('  X(["抽出データ<br>Markdown / CSV"])', '  P --> X', '  H --> X', '  R --> X');
  structLines.push('  subgraph DOC["本書の構成"]', '    direction TB');
  config.chapters.forEach((ch, i) => structLines.push(`    C${i}["第${i + 1}章 ${ch.title}"]`));
  if (config.chapters.length > 1) structLines.push('    ' + config.chapters.map((_, i) => `C${i}`).join(' ~~~ '));
  structLines.push('  end');
  structLines.push('  X --> DOC');
  structLines.push('  classDef src fill:#eef4ff,stroke:#3b6fd8;', '  class P,H,R src;');
  intro += mermaidPlaceholder(structLines.join('\n'), '本書の構成');

  config.chapters.forEach((ch) => {
    let html = `<section class="chapter">` + addHeading(1, ch.title);
    if (ch.lead) html += `<p class="lead">${esc(ch.lead)}</p>`;
    const files = ch.files.map((f) => (typeof f === 'string' ? { file: f } : f));
    files.forEach((f) => {
      const p = path.join(SRC, f.file);
      const exists = fs.existsSync(p);
      status.push({ chapter: ch.title, file: f.file, exists });
      const isCsv = /\.(csv|tsv|txt)$/i.test(f.file);
      if (isCsv || files.length > 1) html += addHeading(2, f.title || f.file.replace(/^\d+[a-z]?_|\.\w+$/g, ''));
      if (!exists) {
        warn(`未格納: ${f.file}`);
        html += `<div class="missing">原本「${esc(f.file)}」が未格納です。<code>${esc(path.relative(ROOT, SRC))}/</code> に格納して再ビルドしてください。</div>`;
        return;
      }
      html += isCsv ? renderCSV(p, f.title || f.file) : renderMarkdown(readText(p), p, { dropTitle: files.length === 1 });
    });
    chaptersHtml += html + '</section>';
  });

  // 本文中のデバイス番号をリンク化（CSV を読み終えてから）
  chaptersHtml = linkDevices(chaptersHtml);

  // 図の描画
  console.log(`▶ 図を描画中（${diagrams.length} 件）`);
  const svgs = await renderDiagrams();
  let figNo = 0;
  const fill = (html) => html.replace(/<!--MERMAID:(\d+)-->/g, (_, i) => {
    const d = diagrams[+i];
    const r = svgs?.[+i];
    figNo++;
    const cap = `<figcaption>図 ${figNo}${d.title ? '　' + esc(d.title) : ''}</figcaption>`;
    if (!svgs) return `<figure class="diagram"><pre class="mermaid">${esc(d.code)}</pre>${cap}</figure>`;
    if (r.error) {
      warn(`図 ${figNo} の描画に失敗: ${r.error.split('\n')[0]}`);
      return `<figure class="diagram error"><div class="err">図を描画できませんでした（Mermaid 記法エラー）<br><small>${esc(r.error)}</small></div><pre><code>${esc(d.code)}</code></pre>${cap}</figure>`;
    }
    return `<figure class="diagram" title="クリックで拡大">${r.svg}${cap}</figure>`;
  });
  intro = fill(intro);
  chaptersHtml = fill(chaptersHtml);

  // 格納状況（巻末）
  const statusHtml = `<section class="chapter appendix">${addHeading(1, '付録　原本ファイル一覧', { numbered: false })}
<div class="tbl-wrap"><table><thead><tr><th>章</th><th>ファイル</th><th>状態</th></tr></thead><tbody>
${status.map((s) => `<tr><td>${esc(s.chapter)}</td><td>${esc(s.file)}</td><td>${s.exists ? '✔ 反映済' : '<span class="ng">未格納</span>'}</td></tr>`).join('')}
</tbody></table></div>
<p class="note">デバイス索引登録数: ${deviceIndex.size} 件 ／ 図: ${figNo} 件 ／ 生成日時: ${new Date().toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' })}</p></section>`;

  const tocHtml = `<nav class="toc"><div class="toc-title">目次</div><ol>${toc.map((t) => `<li class="l${t.level}"><a href="#${t.id}">${t.num ? `<span class="num">${t.num}</span>` : ''}${esc(t.text)}</a></li>`).join('')}</ol></nav>`;

  const cover = `<section class="cover">
  <div class="cover-eq">${esc(config.equipment)}</div>
  <h1 class="cover-title">${esc(config.title)}</h1>
  <div class="cover-sub">${esc(config.subtitle || '')}</div>
  <table class="cover-meta"><tr><th>文書番号</th><td>${esc(config.docNo)}</td></tr><tr><th>版数</th><td>Rev. ${esc(config.revision)}</td></tr><tr><th>作成</th><td>${esc(config.author)}</td></tr><tr><th>発行日</th><td>${new Date().toLocaleDateString('ja-JP', { timeZone: 'Asia/Tokyo' })}</td></tr></table>
</section>
<section class="history"><h2 class="plain">改訂履歴</h2><div class="tbl-wrap"><table><thead><tr><th>版数</th><th>日付</th><th>改訂内容</th><th>担当</th></tr></thead><tbody>
${(config.revisionHistory || []).map((h) => `<tr><td>${esc(h.rev)}</td><td>${esc(h.date)}</td><td>${esc(h.content)}</td><td>${esc(h.by)}</td></tr>`).join('')}
</tbody></table></div></section>`;

  const css = fs.readFileSync(path.join(ROOT, 'tools', 'spec.css'), 'utf8');
  const js = fs.readFileSync(path.join(ROOT, 'tools', 'spec.js'), 'utf8');
  const mermaidFallback = svgs ? '' : `<script>${fs.readFileSync(require.resolve('mermaid/dist/mermaid.min.js'), 'utf8')}</script><script>mermaid.initialize({startOnLoad:true});</script>`;

  const html = `<!DOCTYPE html>
<html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(config.title)}｜${esc(config.equipment)}</title>
<style>${css}</style></head>
<body>
<aside class="side screen-only">${tocHtml}</aside>
<main>
${cover}
<div class="print-only">${tocHtml}</div>
<section class="chapter">${intro}</section>
${chaptersHtml}
${statusHtml}
</main>
<div id="zoom" class="screen-only" hidden><div class="zoom-bar">ホイール: 拡大縮小 ／ ドラッグ: 移動 ／ Esc: 閉じる</div><div class="zoom-body"></div></div>
<script>${js}</script>
${mermaidFallback}
</body></html>`;

  fs.mkdirSync(OUT, { recursive: true });
  const htmlPath = path.join(OUT, `${OUTNAME}.html`);
  fs.writeFileSync(htmlPath, html);
  console.log(`✔ HTML: ${path.relative(ROOT, htmlPath)}`);

  if (WANT_PDF && svgs) {
    const { chromium } = require('playwright');
    const browser = await chromium.launch();
    const page = await browser.newPage();
    await page.goto('file://' + htmlPath);
    await page.emulateMedia({ media: 'print' });
    const pdfPath = path.join(OUT, `${OUTNAME}.pdf`);
    const hdr = `<div style="font-size:8px;width:100%;padding:0 12mm;color:#666;display:flex;justify-content:space-between;font-family:IPAGothic,sans-serif"><span>${esc(config.equipment)}　${esc(config.title)}</span><span>${esc(config.docNo)}　Rev.${esc(config.revision)}</span></div>`;
    const ftr = `<div style="font-size:8px;width:100%;text-align:center;color:#666;font-family:IPAGothic,sans-serif"><span class="pageNumber"></span> / <span class="totalPages"></span></div>`;
    await page.pdf({
      path: pdfPath, format: 'A4', printBackground: true, displayHeaderFooter: true,
      headerTemplate: hdr, footerTemplate: ftr, outline: true, tagged: true,
      margin: { top: '16mm', bottom: '14mm', left: '12mm', right: '12mm' },
    });
    await browser.close();
    console.log(`✔ PDF : ${path.relative(ROOT, pdfPath)}`);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
