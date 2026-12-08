#!/usr/bin/env node
// 仕様書ビルダー
//   src/ の Markdown / CSV を spec.config.json の章立てに従って統合し、
//   dist/<outName>.html（単体で閲覧可能）と dist/<outName>.pdf を出力する。
//
//   - ```mermaid ブロック、及び figures/ の補足図（config.figures で挿入位置を指定）を SVG 図に変換
//   - CSV は表に変換（引用符なしのカンマ混入行を自動補修）し、区分列の点数を円グラフで自動集計
//   - 文書間参照（「12の4.1章」「第6章」）、技術課題 TD-xxx、確認事項 Qxx、デバイス番号をリンク化
//   - 確度・優先度列をバッジ表示、根拠列は小さく表示
//
// 使い方: node tools/build.mjs [--src DIR] [--out DIR] [--no-pdf]

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { Marked } from 'marked';
import iconv from 'iconv-lite';
import { parseFlowchart, parseStateDiagram } from './flow-parse.mjs';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const argVal = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };

const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'spec.config.json'), 'utf8'));
const SRC = path.resolve(ROOT, argVal('--src') || config.sourceDir || 'src');
const OUT = path.resolve(ROOT, argVal('--out') || config.outDir || 'dist');
const OUTNAME = config.outName || 'spec';
const WANT_PDF = !args.includes('--no-pdf');
const EXCLUDE_SECTIONS = (config.excludeSections || []).map((s) => new RegExp(s));
const DEV_EXCLUDE = config.deviceLinkExclude ? new RegExp(config.deviceLinkExclude) : null;

// ================================================================ utilities
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const stripTags = (s) => String(s).replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
const warnings = [];
const warn = (m) => { warnings.push(m); console.warn('  ⚠ ' + m); };
const fileLabel = (f) => (path.basename(f).match(/^(\d+[a-z]?)_/) || [])[1] || path.basename(f).replace(/\.\w+$/, '');

/** UTF-8（BOM 有無）→ だめなら Shift_JIS(CP932) で読む */
function readText(file) {
  const buf = fs.readFileSync(file);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf).replace(/^﻿/, ''); }
  catch { return iconv.decode(buf, 'cp932'); }
}

/** RFC4180 準拠の CSV パーサ（引用符内の改行・カンマ対応、区切りは , / タブ自動判定） */
function parseCSV(text) {
  const firstLine = text.split(/\r?\n/, 1)[0];
  const delim = (firstLine.match(/\t/g) || []).length > (firstLine.match(/,/g) || []).length ? '\t' : ',';
  const rows = []; let row = []; let f = ''; let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c;
    } else if (c === '"' && f === '') q = true;
    else if (c === delim) { row.push(f); f = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(f); rows.push(row); row = []; f = '';
    } else f += c;
  }
  if (f !== '' || row.length) { row.push(f); rows.push(row); }
  return rows.filter((r) => r.some((v) => v.trim() !== ''));
}

const CONF_RE = /^(確定|要確認|推定)/;
/**
 * 引用符で囲まれていないカンマにより列が増えた行を補修する。
 * 「確度」列（確定/要確認/推定）を目印にして、それより前の余分な断片（先頭が空白・数字のもの）を
 * 直前のセルへ戻し、確度より後ろの余りは最終列（根拠）へまとめる。
 */
function repairRow(r, header, fileName, lineNo) {
  const n = header.length;
  if (r.length <= n) return r.concat(Array(n - r.length).fill(''));
  const confIdx = header.findIndex((h) => /確度/.test(h));
  let fields = r.slice();
  if (confIdx >= 0 && confIdx < n - 1) {
    let k = -1;
    for (let i = confIdx; i < fields.length; i++) if (CONF_RE.test(fields[i].trim())) { k = i; break; }
    if (k >= 0) {
      let need = k - confIdx; // 確度より前で減らすべきセル数
      const before = fields.slice(0, k);
      const score = (s) => (/^\s/.test(s) ? 2 : /^\d/.test(s) ? 1 : 0);
      for (const pref of [2, 1]) {
        for (let i = before.length - 1; i > 0 && need > 0; i--) {
          if (score(before[i]) === pref) { before[i - 1] += ',' + (/^\s/.test(before[i]) ? '' : ' ') + before[i]; before.splice(i, 1); need--; }
        }
      }
      while (need-- > 0) { before[confIdx - 1] += ', ' + before[confIdx]; before.splice(confIdx, 1); }
      const after = fields.slice(k);
      const fixedAfter = after.slice(0, n - confIdx - 1).concat([after.slice(n - confIdx - 1).join(',')]);
      fields = before.concat(fixedAfter);
    }
  }
  if (fields.length > n) fields = fields.slice(0, n - 1).concat([fields.slice(n - 1).join(',')]);
  if (r.length !== n) warn(`${fileName} ${lineNo}行目: 列数 ${r.length}→${n} に補修（引用符なしのカンマ）`);
  return fields.concat(Array(Math.max(0, n - fields.length)).fill(''));
}
const unescapeMd = (s) => s.replace(/\\([\[\]_*`#\\])/g, '$1').trim();

// ================================================================ devices
// X0000 と X0 を同一視するためにゼロサプレスしたキーで管理する
const DEVICE_RE = /^([A-Z]{1,3})(\d[0-9A-F]*)((?:\.[0-9A-F]+)?)$/;
const DEVICE_IN_TEXT = /(?<![A-Za-z0-9_\[\]#\/.\\-])([A-Z]{1,3}\d[0-9A-F]*(?:\.[0-9A-F]+)?)(?![A-Za-z0-9_\[])/g;
function devKey(s) {
  const m = String(s).trim().toUpperCase().match(DEVICE_RE);
  return m ? m[1] + (m[2].replace(/^0+(?=.)/, '')) + m[3] : null;
}
const devId = (k) => 'dev-' + k.replace(/\./g, '_');
const deviceIndex = new Map(); // key -> { label, comment, table, tableLabel }

// ================================================================ anchors (prepass)
const anchors = new Set();        // 存在するアンカー id
const titleOfFile = new Map();    // ファイル名 -> 本書での呼び名
const chapterOfFile = new Map();  // ファイル名 -> アンカー id
const secId = (label, num) => `s-${label}-${num.replace(/\./g, '-')}`;
const HEADING_NUM = /^(\d+(?:\.\d+)*|[A-Z])\.?\s+/;
const ROW_ID_RE = /^(TD-\d{3}|Q\d{1,3}|IL-\d{3})$/;
const rowId = (s) => s.toLowerCase();

// ================================================================ 出典・作業工程表記の除去
// 原本の出典表記（`[Cycle.csv:4795]` など）、他ファイル名への参照、作業工程名は仕様書には載せない
const REMOVE_SENTENCES = (config.removeSentences || []).map((x) => new RegExp(x));
const HIDE_COLUMNS = (config.hideColumns || []).map((x) => new RegExp(x));
const CITE_RE = /`\[[^`]*?(?:\.[A-Za-z]{2,4}|_fixed)[^`]*\]`/g;
const FILE_REF_RE = /`([^`]+\.(?:md|csv|pdf|txt))`/g;
function cleanCitations(s) {
  return s.replace(CITE_RE, '')
    .replace(/（T\d+(?:-\d+)?にて[^）]*）/g, '')
    // プログラム出力ファイルの行番号参照（Cycle.csv:3435 など）は POU 名だけにする
    .replace(/\b([A-Za-z][A-Za-z0-9_]*)\.csv(?::\s*\d+(?:\s*[-〜~]\s*\d+)?(?:\s*,\s*\d+(?:\s*[-〜~]\s*\d+)?)*)?/g, '$1')
    .replace(/\[[^\]\n]*?\.(?:csv|pdf|txt|md)(?::[^\]\n]*)?\](?:\s*,\s*)?/g, '')
    .replace(/[、,]\s*）/g, '）').replace(/（\s*[、,]\s*/g, '（').replace(/\s+）/g, '）').replace(/（\s*）/g, '')
    .replace(/[ \t]+([。、])/g, '$1');
}
function cleanSource(md) {
  return md.split('\n').map((line) => {
    if (/^\s*\|/.test(line)) return cleanCitations(line);
    // 文単位: 作業工程名・本書に含まれないファイルへの参照を含む文は削除
    const sentences = line.split(/(?<=。)/);
    const kept = sentences.filter((t) => {
      if (REMOVE_SENTENCES.some((re) => re.test(t))) return false;
      for (const m of t.matchAll(FILE_REF_RE)) if (!chapterOfFile.has(m[1])) return false;
      return true;
    });
    if (sentences.length && !kept.length && /。$/.test(line.trim())) return '';
    return cleanCitations(kept.join(''));
  }).join('\n');
}

// ================================================================ mermaid collection
const diagrams = []; // { code, title }
function mermaidPlaceholder(code, title = '', renderer = '') {
  diagrams.push({ code: code.trim(), title, renderer });
  return `<!--MERMAID:${diagrams.length - 1}-->`;
}
const pie = (title, counts) => {
  const entries = [...counts].sort((a, b) => b[1] - a[1]);
  return mermaidPlaceholder(`pie showData\n  title ${title}\n` + entries.map(([k, v]) => `  "${k.replace(/"/g, "'")}" : ${v}`).join('\n'), title);
};

// ================================================================ toc
const toc = []; // { level, num, text, id }
let autoId = 0;
function headingHtml(level, { num = '', text, html, id }) {
  id = id || 'sec-' + (++autoId);
  if (level <= 3) toc.push({ level, num, text, id });
  return `<h${level} id="${id}">${num ? `<span class="num">${esc(num)}</span>` : ''}${html ?? esc(text)}</h${level}>`;
}

// ================================================================ cell decoration
function badge(text, header) {
  const t = stripTags(text).trim();
  if (/確度/.test(header)) {
    if (/^確定/.test(t) && !/要確認/.test(t)) return `<span class="st ok">${text}</span>`;
    if (/^確定/.test(t)) return `<span class="st ok-part">${text}</span>`;
    if (/^要確認/.test(t)) return `<span class="st warn">${text}</span>`;
    if (/^推定/.test(t)) return `<span class="st mid">${text}</span>`;
  }
  if (/優先度/.test(header) && /^(高|中|低)$/.test(t)) return `<span class="pr pr-${{ 高: 'h', 中: 'm', 低: 'l' }[t]}">${t}</span>`;
  if (/^区分/.test(header) && t.length <= 6) return `<span class="tag">${text}</span>`;
  return text;
}
const colClass = (h) => (/^根拠/.test(h) ? ' class="src-col"' : /確度|優先度/.test(h) ? ' class="nw"' : '');
const CATEGORY_HDR = /^(区分|分類|優先度|種別|ロボット|方向|確度|ラッチ|設定方法)/;

function categoryCharts(header, body, { maxDistinct = 8, minRows = 10, max = 3 } = {}) {
  if (body.length < minRows || max <= 0) return '';
  const charts = [];
  header.forEach((h, c) => {
    if (charts.length >= max || !CATEGORY_HDR.test(h)) return;
    const counts = new Map();
    for (const r of body) {
      let v = stripTags(r[c] || '').trim() || '（空欄）';
      if (/確度/.test(h)) v = /^確定/.test(v) && /要確認/.test(v) ? '確定（一部要確認）' : v.replace(/[（(].*$/, '').trim();
      counts.set(v, (counts.get(v) || 0) + 1);
    }
    if (counts.size >= 2 && counts.size <= maxDistinct) charts.push(pie(`${h.replace(/[（(].*$/, '')}別の件数`, counts));
  });
  return charts.join('');
}

// ================================================================ markdown
function renderMarkdown(md, srcFile, label, { dropTitle }) {
  const marked = new Marked({ gfm: true, breaks: false });
  let tokens = marked.lexer(md);

  // タイトル(H1)は章見出しに置き換える
  const firstH = tokens.find((t) => t.type === 'heading');
  if (dropTitle && firstH && firstH.depth === 1 && tokens.filter((t) => t.type === 'heading' && t.depth === 1).length === 1) {
    tokens = tokens.filter((t) => t !== firstH);
  }
  // 除外セクション（作業用の「ターン末尾出力」など）
  const kept = []; let skipDepth = 0;
  for (const t of tokens) {
    if (t.type === 'heading') {
      if (skipDepth && t.depth <= skipDepth) skipDepth = 0;
      if (!skipDepth && EXCLUDE_SECTIONS.some((re) => re.test(t.text))) { skipDepth = t.depth; continue; }
    }
    if (!skipDepth && t.type !== 'hr') kept.push(t);
  }
  tokens = kept;

  // 文書情報（「対象設備: …」で始まる冒頭段落）
  const metaIdx = tokens.findIndex((t) => t.type === 'paragraph' && /^対象設備[:：]/.test(t.raw));
  if (metaIdx >= 0) {
    const rows = tokens[metaIdx].raw.trim().split(/\n/).map((l) => l.split(/[:：]\s*/)).filter((p) => p.length > 1 && !/^(参照元|出典|文書区分)/.test(p[0]));
    const html = `<table class="doc-meta">${rows.map(([k, ...v]) => `<tr><th>${esc(k)}</th><td>${marked.parseInline(v.join(': '))}</td></tr>`).join('')}</table>`;
    tokens[metaIdx] = { type: 'html', raw: html, text: html, block: true };
  }

  // 補足図の挿入
  for (const fig of (config.figures || []).filter((f) => f.file === path.basename(srcFile))) {
    const norm = (s) => s.replace(/`/g, '').trim();
    const hi = tokens.findIndex((t) => t.type === 'heading' && norm(t.text).startsWith(norm(fig.after)));
    if (hi < 0) { warn(`補足図 ${fig.src}: 見出し「${fig.after}」が ${path.basename(srcFile)} に見つかりません`); continue; }
    const figPath = path.join(ROOT, fig.src);
    if (!fs.existsSync(figPath)) { warn(`補足図ファイルがありません: ${fig.src}`); continue; }
    let at = hi + 1;
    if (fig.position === 'end') { while (at < tokens.length && tokens[at].type !== 'heading') at++; }
    else { while (at < tokens.length && (tokens[at].type === 'paragraph' || tokens[at].type === 'space' || (tokens[at].type === 'html' && /added-fig/.test(tokens[at].raw)))) at++; }
    const ph = mermaidPlaceholder(fs.readFileSync(figPath, 'utf8'), fig.title || '', fig.renderer || '');
    const html = `<div class="added-fig">${ph}</div>`;
    tokens.splice(at, 0, { type: 'html', raw: html, text: html, block: true });
  }

  const minDepth = Math.min(...tokens.filter((t) => t.type === 'heading').map((t) => t.depth), 9);
  const shift = 2 - (minDepth === 9 ? 2 : minDepth);
  const baseDir = path.dirname(srcFile);
  let lastHeading = '';

  marked.use({
    renderer: {
      code({ text, lang }) {
        if ((lang || '').trim().toLowerCase() === 'mermaid') return mermaidPlaceholder(text, lastHeading);
        return `<pre><code class="lang-${esc(lang || '')}">${esc(text)}</code></pre>`;
      },
      heading({ tokens: tk, depth }) {
        const level = Math.min(depth + shift, 6);
        const inner = this.parser.parseInline(tk);
        const plain = stripTags(inner);
        const m = plain.match(HEADING_NUM);
        lastHeading = plain;
        const id = m ? secId(label, m[1]) : undefined;
        return headingHtml(level, { text: plain, html: inner, id });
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
        let header = token.header.map((c) => stripTags(this.parser.parseInline(c.tokens)).trim());
        let rows = token.rows.map((r) => r.map((c) => this.parser.parseInline(c.tokens)));
        const keep = header.map((h) => !HIDE_COLUMNS.some((re) => re.test(h)));
        header = header.filter((_, i) => keep[i]); rows = rows.map((r) => r.filter((_, i) => keep[i]));
        const charts = categoryCharts(header, rows);
        const th = header.map((h) => `<th${colClass(h)}>${esc(h)}</th>`).join('');
        const tb = rows.map((r) => {
          const first = stripTags(r[0] || '').trim();
          const idAttr = ROW_ID_RE.test(first) ? ` id="${rowId(first)}"` : '';
          return `<tr${idAttr}>${r.map((c, i) => `<td${colClass(header[i] || '')}>${badge(c, header[i] || '')}</td>`).join('')}</tr>`;
        }).join('\n');
        return `${charts ? `<div class="chart-row">${charts}</div>` : ''}<div class="tbl-wrap"><table class="md cols-${header.length}"><thead><tr>${th}</tr></thead><tbody>${tb}</tbody></table></div>`;
      },
    },
  });
  return marked.parser(tokens);
}

// ================================================================ csv
function loadCSV(file) {
  const raw = parseCSV(readText(file));
  if (!raw.length) return { header: [], body: [], addrCols: [] };
  const fullHeader = raw[0].map(unescapeMd);
  const keep = fullHeader.map((h) => !HIDE_COLUMNS.some((re) => re.test(h)));
  const header = fullHeader.filter((_, i) => keep[i]);
  const body = raw.slice(1).map((r, i) => repairRow(r, fullHeader, path.basename(file), i + 2).map(unescapeMd).filter((_, c) => keep[c]).map(cleanCitations));
  // デバイス列の推定: 値の6割以上がデバイス表記で、見出しがロボット名などでない列
  const addrCols = header.map((h, c) => {
    if (/ロボット|名称|種別|番号/.test(h)) return -1;
    const vals = body.map((r) => r[c]).filter(Boolean);
    return vals.length && vals.filter((v) => devKey(v)).length / vals.length >= 0.6 ? c : -1;
  }).filter((c) => c >= 0);
  let commentCol = header.findIndex((h, i) => /名称|信号名|コメント/.test(h) && !addrCols.includes(i));
  if (commentCol < 0) commentCol = header.findIndex((_, i) => !addrCols.includes(i));
  const purposeCol = header.findIndex((h) => /^用途/.test(h));
  return { header, body, addrCols, commentCol, purposeCol };
}

function indexCSV(data, title, label) {
  const { header, body, addrCols, commentCol, purposeCol } = data;
  const robotCol = header.findIndex((h) => /^ロボット$/.test(h));
  const sigCols = [header.findIndex((h) => /^種別/.test(h)), header.findIndex((h) => /^番号$/.test(h))];
  for (const r of body) for (const c of addrCols) {
    const k = devKey(r[c]);
    if (!k || deviceIndex.has(k)) continue;
    let comment = commentCol >= 0 ? r[commentCol] : '';
    if (purposeCol >= 0 && r[purposeCol] && r[purposeCol] !== comment) comment += `（${r[purposeCol]}）`;
    if (robotCol >= 0 && sigCols.every((i) => i >= 0)) comment = `${r[robotCol]} ${r[sigCols[0]]}[${r[sigCols[1]]}] ${comment}`;
    deviceIndex.set(k, { label: r[c], comment, table: title, tableLabel: label });
  }
}

function renderCSV(data, file, title) {
  const { header, body, addrCols } = data;
  if (!header.length) return `<p class="missing">（データなし）</p>`;
  let charts = '';
  if (addrCols.length) {
    const counts = new Map();
    for (const r of body) {
      const m = (r[addrCols[0]] || '').toUpperCase().match(/^[A-Z]+/);
      if (m) counts.set(m[0], (counts.get(m[0]) || 0) + 1);
    }
    if (counts.size >= 2 && counts.size <= 10) charts += pie(`デバイス種別ごとの点数（${header[addrCols[0]]}）`, counts);
  }
  charts += categoryCharts(header, body, { maxDistinct: 8, minRows: 5, max: charts ? 2 : 3 });
  const fid = 'tbl-' + fileLabel(file);
  const anchored = new Set();
  const tbody = body.map((r) => `<tr>${r.map((v, c) => {
    let cell = esc(v).replace(/\n/g, '<br>');
    const k = addrCols.includes(c) ? devKey(v) : null;
    if (k && deviceIndex.get(k)?.table === title && !anchored.has(k)) {
      anchored.add(k);
      cell = `<span class="anchor" id="${devId(k)}">${cell}</span>`;
    }
    return `<td${colClass(header[c])}>${badge(cell, header[c])}</td>`;
  }).join('')}</tr>`).join('\n');

  return `
<div class="csv-meta"><span class="badge">データ件数 ${body.length} 件</span></div>
${charts ? `<div class="chart-row">${charts}</div>` : ''}
<div class="tbl-tools screen-only"><input type="search" placeholder="この表を絞り込み（スペース区切りで AND 検索。例: RB1 干渉外）" data-filter="${fid}"><span class="hit"></span></div>
<div class="tbl-wrap data"><table class="data" id="${fid}"><thead><tr>${header.map((h) => `<th${colClass(h)}>${esc(h)}</th>`).join('')}</tr></thead><tbody>${tbody}</tbody></table></div>`;
}

// ================================================================ linking
function linkify(html, ownLabel) {
  const parts = html.split(/(<[^>]+>|<!--[\s\S]*?-->)/);
  const stack = [];
  const SKIP = /^(pre|a|svg|h[1-6]|script|style|th)$/;
  let inCode = false;
  const a = (href, inner, tip, cls = 'xref') => `<a class="${cls}" href="#${href}"${tip ? ` data-tip="${esc(tip)}"` : ''}>${inner}</a>`;

  const devLink = (d, inner) => {
    const k = devKey(d);
    if (!k || (DEV_EXCLUDE && DEV_EXCLUDE.test(k))) return null;
    const info = deviceIndex.get(k);
    if (!info) return null;
    return a(devId(k), inner, `${info.label}：${info.comment || '（コメントなし）'}〔${info.tableLabel} ${info.table}〕`, 'dev');
  };
  const codeLink = (txt) => {
    const t = stripTags(txt).trim();
    if (ROW_ID_RE.test(t) && anchors.has(rowId(t))) return a(rowId(t), `<code>${txt}</code>`);
    if (chapterOfFile.has(t)) return a(chapterOfFile.get(t), esc(titleOfFile.get(t) || t));
    return devLink(t, `<code>${txt}</code>`);
  };
  const textLinks = (s) => s
    .replace(/(\d{2}[a-z]?)の(\d+(?:\.\d+)*)(章|節)/g, (all, f, n) => (anchors.has(secId(f, n)) ? a(secId(f, n), all) : all))
    .replace(/第(\d+(?:\.\d+)*)(章|節)/g, (all, n) => (anchors.has(secId(ownLabel, n)) ? a(secId(ownLabel, n), all) : all))
    .replace(/(?<![A-Za-z0-9-])(TD-\d{3}|Q\d{1,3})(?![0-9])/g, (all) => (anchors.has(rowId(all)) ? a(rowId(all), all) : all))
    .replace(DEVICE_IN_TEXT, (all, d) => devLink(d, d) ?? all);

  const out = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (!p) continue;
    if (p.startsWith('<')) {
      const m = p.match(/^<(\/?)([a-zA-Z0-9]+)/);
      if (m && !p.endsWith('/>')) {
        const tag = m[2].toLowerCase();
        // <code>X</code> を丸ごとリンクにする
        if (tag === 'code' && !m[1] && !stack.length && parts[i + 2] === '</code>') {
          const link = codeLink(parts[i + 1]);
          if (link) { out.push(link); i += 2; continue; }
        }
        if (SKIP.test(tag)) { if (m[1]) stack.pop(); else stack.push(tag); }
        if (tag === 'code') inCode = !m[1];
      }
      out.push(p); continue;
    }
    out.push(stack.length || inCode ? p : textLinks(p));
  }
  return out.join('');
}

// ================================================================ mermaid → svg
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
  await page.addScriptTag({ path: require.resolve('elkjs/lib/elk.bundled.js') });
  await page.addScriptTag({ path: path.join(ROOT, 'tools', 'flow-render.js') });
  // flowchart は自前の描画（ELK 配置・工程フロー図風）、それ以外は Mermaid
  const useFlow = (config.flowRenderer || 'flow') !== 'mermaid';
  // 矢印のない接続（--- / <-->）が4割以上の構成図・接続図は、工程フロー形式に向かないため Mermaid で描く
  const graphs = diagrams.map((d) => {
    if (!useFlow || d.renderer === 'mermaid') return null;
    const g = parseFlowchart(d.code) || parseStateDiagram(d.code);
    if (!g || d.renderer === 'flow') return g;
    const vis = g.edges.filter((e) => e.type !== 'invisible');
    const undirected = vis.filter((e) => !e.arrow || e.both).length;
    return vis.length && undirected / vis.length >= 0.4 ? null : g;
  });
  const results = await page.evaluate(async ([list, graphs]) => {
    mermaid.initialize({
      startOnLoad: false, theme: 'default', securityLevel: 'loose',
      fontFamily: '"IPAGothic","Noto Sans JP","Yu Gothic","Meiryo",sans-serif',
      htmlLabels: false, flowchart: { htmlLabels: false, curve: 'basis', wrappingWidth: 400 },
      themeVariables: {
        fontSize: '14px',
        pie1: '#3b6fd8', pie2: '#f28e2b', pie3: '#59a14f', pie4: '#e15759', pie5: '#76b7b2', pie6: '#edc948',
        pie7: '#b07aa1', pie8: '#ff9da7', pie9: '#9c755f', pie10: '#bab0ac', pie11: '#86bcb6', pie12: '#d4a6c8',
        pieStrokeColor: '#ffffff', pieOuterStrokeColor: '#cccccc', pieSectionTextColor: '#ffffff',
        pieTitleTextSize: '18px', pieLegendTextSize: '15px', pieSectionTextSize: '14px',
      },
    });
    const out = [];
    for (let i = 0; i < list.length; i++) {
      if (graphs[i]) {
        try { out.push({ svg: await window.renderFlow(graphs[i], 'f' + i + '_'), flow: true }); continue; }
        catch (e) { console.error(e); }
      }
      try { out.push({ svg: (await mermaid.render('mmd' + i, list[i])).svg }); }
      catch (e) {
        document.querySelectorAll('[id^="dmmd"]').forEach((n) => n.remove());
        out.push({ error: String(e?.message || e) });
      }
    }
    return out;
  }, [diagrams.map((d) => d.code), graphs]);
  await browser.close();
  return results;
}

// ================================================================ build
async function main() {
  console.log(`▶ 入力: ${path.relative(ROOT, SRC) || '.'}  出力: ${path.relative(ROOT, OUT)}`);

  // ---- prepass: 章・節アンカー、TD/Q 行アンカー、CSV（デバイス索引）
  const chapters = config.chapters.map((ch, ci) => ({
    ...ch, id: `ch-${ci + 1}`,
    files: ch.files.map((f) => (typeof f === 'string' ? { file: f } : f)).map((f) => ({ ...f, path: path.join(SRC, f.file), label: f.label || fileLabel(f.file) })),
  }));
  const csvData = new Map();
  for (const ch of chapters) for (const f of ch.files) {
    f.anchor = ch.files.length > 1 ? `f-${fileLabel(f.file)}` : ch.id;
    chapterOfFile.set(f.file, f.anchor);
  }
  for (const ch of chapters) for (const f of ch.files) {
    f.exists = fs.existsSync(f.path);
    f.isCsv = /\.(csv|tsv)$/i.test(f.file);
    f.anchor = ch.files.length > 1 ? `f-${f.label}` : ch.id;
    chapterOfFile.set(f.file, f.anchor); anchors.add(f.anchor);
    titleOfFile.set(f.file, `「${f.label} ${f.title || ch.title}」`);
    if (!f.exists) continue;
    if (f.isCsv) {
      const d = loadCSV(f.path); csvData.set(f.file, d); indexCSV(d, f.title || f.file, f.label);
    } else {
      const md = cleanSource(readText(f.path));
      for (const t of new Marked().lexer(md)) {
        if (t.type === 'heading') { const m = t.text.replace(/`/g, '').match(HEADING_NUM); if (m) anchors.add(secId(f.label, m[1])); }
      }
      for (const m of md.matchAll(/^\|\s*`?(TD-\d{3}|Q\d{1,3}|IL-\d{3})`?\s*\|/gm)) anchors.add(rowId(m[1]));
    }
  }
  if (DEV_EXCLUDE) {
    const ex = [...deviceIndex.keys()].filter((k) => DEV_EXCLUDE.test(k));
    if (ex.length) console.log(`  ・本文リンク対象外にしたデバイス: ${ex.join(', ')}`);
  }

  // ---- 本書について
  let intro = headingHtml(1, { text: '本書について', id: 'about' });
  intro += `<p>本書は、PLC プログラム・タッチパネル（GOT）・ロボットプログラムから抽出した情報を統合した設備仕様書です。原本（文書番号 ${chapters.map((c) => esc(c.label)).join('・')}）を下図の構成でまとめています。</p>`;
  const sl = ['flowchart LR', '  P["PLC プログラム"]', '  H["タッチパネル（GOT）"]', '  R["ロボットプログラム"]',
    '  X(["抽出・解析"])', '  P --> X', '  H --> X', '  R --> X'];
  chapters.forEach((ch, i) => sl.push(`  X --> C${i}["${ch.label}<br>${ch.title}"]`));
  sl.push('  classDef src fill:#eef4ff,stroke:#3b6fd8;', '  class P,H,R src;');
  intro += mermaidPlaceholder(sl.join('\n'), '本書の構成', 'mermaid');
  intro += headingHtml(2, { text: '読み方', id: 'howto' });
  intro += `<div class="tbl-wrap"><table class="md"><thead><tr><th>表記</th><th>意味</th></tr></thead><tbody>
<tr><td>章番号「11」「12」…</td><td>原本の文書番号です。各章内の節番号（1.1 など）は原本のまま残しています。</td></tr>
<tr><td>「12の4.1章」</td><td>文書 12 の 4.1 節を指します（クリックで該当箇所へ移動）。各文書内の「第4章」「第4.1節」はその文書自身の節を指します。</td></tr>
<tr><td><a class="xref">TD-007</a> / <a class="xref">Q18</a></td><td>技術課題（章 13）／社内確認事項（章 15）の番号です。クリックで該当行へ移動します。</td></tr>
<tr><td><a class="dev"><code>X1026</code></a></td><td>デバイス番号です。マウスを重ねるとコメント、クリックで別表（12a〜12d）の該当行へ移動します。</td></tr>
<tr><td><span class="st ok">確定</span> <span class="st ok-part">確定（一部要確認）</span> <span class="st warn">要確認</span></td><td>記載内容の確度です。</td></tr>
<tr><td><span class="fig-tag">補足図</span></td><td>原本の本文をもとに本書で追加した図です。原本の記載内容を図解したもので、新たな仕様を追加するものではありません。</td></tr>
</tbody></table></div>`;

  // ---- 本文
  const status = [];
  let body = '';
  for (const ch of chapters) {
    let html = `<section class="chapter${ch.landscape ? ' landscape' : ''}">` + headingHtml(1, { num: ch.label, text: ch.title, id: ch.id });
    if (ch.lead) html += `<p class="lead">${esc(ch.lead)}</p>`;
    for (const f of ch.files) {
      status.push({ chapter: `${ch.label} ${ch.title}`, file: f.file, exists: f.exists });
      if (ch.files.length > 1) html += headingHtml(2, { num: f.label, text: f.title || f.file.replace(/^\d+[a-z]?_|\.\w+$/g, ''), id: f.anchor });
      if (!f.exists) {
        warn(`未格納: ${f.file}`);
        html += `<div class="missing">原本「${esc(f.file)}」が未格納です。<code>${esc(path.relative(ROOT, SRC))}/</code> に格納して再ビルドしてください。</div>`;
        continue;
      }
      const part = f.isCsv ? renderCSV(csvData.get(f.file), f.path, f.title || f.file)
        : renderMarkdown(cleanSource(readText(f.path)), f.path, f.label, { dropTitle: ch.files.length === 1 });
      html += linkify(part, f.label);
    }
    body += html + '</section>';
  }

  // ---- 図
  console.log(`▶ 図を描画中（${diagrams.length} 件）`);
  const svgs = await renderDiagrams();
  let figNo = 0;
  const fill = (html) => html.replace(/<div class="added-fig"><!--MERMAID:(\d+)--><\/div>|<!--MERMAID:(\d+)-->/g, (_, ia, ib) => {
    const added = ia !== undefined; const i = added ? ia : ib;
    const d = diagrams[+i]; const r = svgs?.[+i];
    figNo++;
    const cap = `<figcaption>${added ? '<span class="fig-tag">補足図</span>' : ''}図 ${figNo}${d.title ? '　' + esc(d.title) : ''}</figcaption>`;
    const cls = `diagram${added ? ' added' : ''}`;
    if (!svgs) return `<figure class="${cls}"><pre class="mermaid">${esc(d.code)}</pre>${cap}</figure>`;
    if (r.error) {
      warn(`図 ${figNo}（${d.title}）の描画に失敗: ${r.error.split('\n')[0]}`);
      return `<figure class="diagram error"><div class="err">図を描画できませんでした（Mermaid 記法エラー）<br><small>${esc(r.error)}</small></div><pre><code>${esc(d.code)}</code></pre>${cap}</figure>`;
    }
    return `<figure class="${cls}" title="クリックで拡大">${r.svg}${cap}</figure>`;
  });
  intro = fill(intro);
  body = fill(body);

  // ---- 付録
  const repaired = warnings.filter((w) => /補修/.test(w)).length;
  const appendix = !config.showAppendix ? '' : `<section class="chapter landscape appendix">${headingHtml(1, { text: '付録　原本ファイル一覧', id: 'appendix' })}
<div class="tbl-wrap"><table class="md"><thead><tr><th>章</th><th>ファイル</th><th>状態</th></tr></thead><tbody>
${status.map((s) => `<tr><td>${esc(s.chapter)}</td><td>${esc(s.file)}</td><td>${s.exists ? '<span class="st ok">反映済</span>' : '<span class="st warn">未格納</span>'}</td></tr>`).join('')}
</tbody></table></div>
${(config.excludeSections || []).length ? `<p class="note">原本の作業記録セクション（${esc(config.excludeSections.join('、'))}）は本書には掲載していません。</p>` : ''}
${repaired ? `<p class="note">CSV のうち引用符なしのカンマを含む ${repaired} 行は、列数を自動補修して掲載しています。</p>` : ''}
<p class="note">デバイス索引: ${deviceIndex.size} 件 ／ 図: ${figNo} 件 ／ 生成日時: ${new Date().toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' })}</p></section>`;

  const tocItem = (t) => `<li class="l${t.level}"><a href="#${t.id}">${t.num ? `<span class="num">${esc(t.num)}</span>` : ''}${esc(t.text)}</a></li>`;
  const tocHtml = `<nav class="toc"><div class="toc-title">目次</div><ol>${toc.map(tocItem).join('')}</ol></nav>`;
  const tocPrint = `<nav class="toc"><div class="toc-title">目次</div><ol>${toc.filter((t) => t.level <= 2).map(tocItem).join('')}</ol></nav>`;

  const cover = `<section class="cover">
  <div class="cover-eq">${esc(config.equipment)}</div>
  <h1 class="cover-title">${esc(config.title)}</h1>
  <div class="cover-sub">${esc(config.subtitle || '')}</div>
  <table class="cover-meta"><tr><th>文書番号</th><td>${esc(config.docNo)}</td></tr><tr><th>版数</th><td>Rev. ${esc(config.revision)}</td></tr><tr><th>作成</th><td>${esc(config.author)}</td></tr><tr><th>発行日</th><td>${new Date().toLocaleDateString('ja-JP', { timeZone: 'Asia/Tokyo' })}</td></tr></table>
  ${config.notice ? `<p class="cover-notice">${esc(config.notice)}</p>` : ''}
</section>
<section class="history"><h2 class="plain">改訂履歴</h2><div class="tbl-wrap"><table class="md"><thead><tr><th>版数</th><th>日付</th><th>改訂内容</th><th>担当</th></tr></thead><tbody>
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
<aside class="side screen-only"><div class="side-search"><input type="search" id="toc-filter" placeholder="目次を検索"></div>${tocHtml}</aside>
<main>
${cover}
<div class="print-only print-toc">${tocPrint}</div>
<section class="chapter landscape">${intro}</section>
${body}
${appendix}
</main>
<div id="zoom" class="screen-only" hidden><div class="zoom-bar">ホイール: 拡大縮小 ／ ドラッグ: 移動 ／ Esc・背景クリック: 閉じる</div><div class="zoom-body"></div></div>
<script>${js}</script>
${mermaidFallback}
</body></html>`;

  fs.mkdirSync(OUT, { recursive: true });
  const htmlPath = path.join(OUT, `${OUTNAME}.html`);
  fs.writeFileSync(htmlPath, html);
  console.log(`✔ HTML: ${path.relative(ROOT, htmlPath)}（${(Buffer.byteLength(html) / 1024 / 1024).toFixed(1)} MB）`);

  if (WANT_PDF && svgs) {
    const { chromium } = require('playwright');
    const browser = await chromium.launch();
    const page = await browser.newPage();
    await page.goto('file://' + htmlPath);
    await page.emulateMedia({ media: 'print' });
    const pdfPath = path.join(OUT, `${OUTNAME}.pdf`);
    const hdr = `<div style="font-size:7px;width:100%;padding:0 10mm;color:#666;display:flex;justify-content:space-between;font-family:IPAGothic,sans-serif"><span>${esc(config.equipment)}　${esc(config.title)}</span><span>${esc(config.docNo)}　Rev.${esc(config.revision)}</span></div>`;
    const ftr = `<div style="font-size:7px;width:100%;text-align:center;color:#666;font-family:IPAGothic,sans-serif"><span class="pageNumber"></span> / <span class="totalPages"></span></div>`;
    await page.pdf({
      path: pdfPath, preferCSSPageSize: true, printBackground: true, displayHeaderFooter: true,
      headerTemplate: hdr, footerTemplate: ftr, outline: true, tagged: true,
      margin: { top: '14mm', bottom: '12mm', left: '10mm', right: '10mm' },
    });
    await browser.close();
    console.log(`✔ PDF : ${path.relative(ROOT, pdfPath)}`);
  }
  const others = warnings.filter((w) => !/補修/.test(w));
  console.log(`▶ 警告 ${others.length} 件、CSV 補修 ${repaired} 行`);
}

main().catch((e) => { console.error(e); process.exit(1); });
