// Mermaid flowchart（サブセット）→ グラフ構造への変換
// 対応: flowchart/graph TD|TB|BT|LR|RL、ノード形状、エッジ（--> --- -.-> ==> ~~~、|ラベル|、-- ラベル -->、&）、
//       subgraph / end / direction、classDef / class / :::、style、linkStyle
// 戻り値の graph は tools/flow-render.js（ブラウザ側）が ELK で配置して SVG にする。

const SHAPES = [
  // [開き, 閉じ, 形状] 長い記号を先に
  ['(((', ')))', 'circle'], ['([', '])', 'stadium'], ['[(', ')]', 'cylinder'], ['[[', ']]', 'subroutine'],
  ['((', '))', 'circle'], ['{{', '}}', 'hexagon'], ['[/', '/]', 'para'], ['[\\', '\\]', 'para'],
  ['[/', '\\]', 'trap'], ['[\\', '/]', 'trap'], ['>', ']', 'flag'],
  ['[', ']', 'rect'], ['(', ')', 'round'], ['{', '}', 'diamond'],
];
const LINK_RE = /^\s*(<?)(-{2,}|={2,}|-\.+-|~{3,})(>|o|x)?\s*/; // -->, ---, ==>, -.->, ~~~
const LINK_TEXT_RE = /^\s*(<?)(--|==|-\.)\s+([^>]*?)\s+(-{2,}|={2,}|\.-)(>)?\s*/; // -- text -->

function decode(s) {
  return s.replace(/#quot;/g, '"').replace(/#amp;/g, '&').replace(/#lt;/g, '<').replace(/#gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ');
}
export function labelLines(s) {
  return decode(String(s).replace(/^"(.*)"$/s, '$1'))
    .split(/<br\s*\/?>|\\n/i)
    .map((l) => l.replace(/<[^>]+>/g, '').replace(/\*\*/g, '').trim())
    .filter((l, i, a) => l || (i > 0 && i < a.length - 1));
}
function parseStyle(s) {
  const o = {};
  for (const kv of s.replace(/;\s*$/, '').split(',')) {
    const m = kv.match(/^\s*([\w-]+)\s*:\s*(.+?)\s*$/);
    if (m) o[m[1]] = m[2];
  }
  return o;
}

export function parseFlowchart(code) {
  const lines = code.replace(/\r/g, '').split('\n');
  let i = 0;
  while (i < lines.length && (!lines[i].trim() || /^\s*%%/.test(lines[i]))) i++;
  const head = (lines[i] || '').trim().match(/^(flowchart|graph)\s*(TD|TB|BT|LR|RL)?\s*;?$/);
  if (!head) return null;
  const g = { dir: head[2] === 'LR' || head[2] === 'RL' ? 'LR' : 'TD', nodes: new Map(), edges: [], groups: [], classDefs: {}, order: [] };
  const groupStack = [];
  const node = (id) => {
    if (!g.nodes.has(id)) {
      g.nodes.set(id, { id, lines: [id], shape: 'rect', classes: [], style: {}, group: groupStack.at(-1)?.id ?? null });
      g.order.push(id);
      if (groupStack.length) groupStack.at(-1).children.push(id);
    }
    return g.nodes.get(id);
  };

  // ノード参照を1つ読む（id, 形状+ラベル, :::class）
  function readNode(s) {
    const m = s.match(/^\s*([A-Za-z0-9_぀-ヿ一-鿿][\w぀-ヿ一-鿿-]*)/);
    if (!m) return null;
    let rest = s.slice(m[0].length);
    const id = m[1];
    const groupRef = g.groups.find((gr) => gr.id === id);
    const n = groupRef ? null : node(id);
    for (const [open, close, shape] of SHAPES) {
      if (!rest.startsWith(open)) continue;
      const body = rest.slice(open.length);
      let end;
      if (body.startsWith('"')) {
        const q = body.indexOf('"', 1);
        end = q >= 0 && body.slice(q + 1).startsWith(close) ? q + 1 : -1;
      } else end = body.indexOf(close);
      if (end < 0) continue;
      if (n) { n.lines = labelLines(body.slice(0, end)); n.shape = shape; }
      rest = body.slice(end + close.length);
      break;
    }
    const cm = rest.match(/^:::([\w-]+)/);
    if (cm) { if (n) n.classes.push(cm[1]); rest = rest.slice(cm[0].length); }
    return { id, rest };
  }
  function readNodes(s) { // A & B
    const ids = [];
    let r = readNode(s);
    if (!r) return null;
    ids.push(r.id);
    while (/^\s*&/.test(r.rest)) {
      r = readNode(r.rest.replace(/^\s*&/, ''));
      if (!r) return null;
      ids.push(r.id);
    }
    return { ids, rest: r.rest };
  }
  function readLink(s) {
    let m = s.match(LINK_TEXT_RE);
    let label = null, op, arrow, rest, both;
    if (m) { op = m[2]; label = m[3]; arrow = !!m[5]; both = !!m[1]; rest = s.slice(m[0].length); }
    else {
      m = s.match(LINK_RE);
      if (!m) return null;
      op = m[2]; arrow = !!m[3]; both = !!m[1]; rest = s.slice(m[0].length);
      const lm = rest.match(/^\|((?:"[^"]*")|[^|]*)\|\s*/);
      if (lm) { label = lm[1]; rest = rest.slice(lm[0].length); }
    }
    const type = op.startsWith('~') ? 'invisible' : op.startsWith('=') ? 'thick' : op.includes('.') ? 'dotted' : 'normal';
    return { type, arrow, both: both && arrow, label: label == null ? null : labelLines(label), rest };
  }

  for (i++; i < lines.length; i++) {
    let line = lines[i].replace(/%%.*$/, '').trim().replace(/;$/, '');
    if (!line) continue;
    let m;
    if ((m = line.match(/^subgraph\s+(.+)$/))) {
      const t = m[1].trim();
      const mm = t.match(/^([\w-]+)\s*\[(.*)\]$/);
      const gl = labelLines(mm ? mm[2] : t);
      const gr = { id: mm ? mm[1] : t.replace(/\s+/g, '_'), title: gl.join(' '), lines: gl, children: [], parent: groupStack.at(-1)?.id ?? null, dir: null };
      if (groupStack.length) groupStack.at(-1).children.push(gr.id);
      g.groups.push(gr); groupStack.push(gr);
      continue;
    }
    if (line === 'end') { groupStack.pop(); continue; }
    if ((m = line.match(/^direction\s+(\w+)/))) { if (groupStack.length) groupStack.at(-1).dir = m[1]; continue; }
    if ((m = line.match(/^classDef\s+([\w,-]+)\s+(.+)$/))) { for (const c of m[1].split(',')) g.classDefs[c] = parseStyle(m[2]); continue; }
    if ((m = line.match(/^class\s+([\w\s,぀-鿿-]+?)\s+([\w-]+)$/))) {
      for (const id of m[1].split(',')) { const t = id.trim(); if (g.nodes.has(t)) node(t).classes.push(m[2]); else { const gr = g.groups.find((x) => x.id === t); if (gr) (gr.classes ||= []).push(m[2]); } }
      continue;
    }
    if ((m = line.match(/^style\s+([\w-]+)\s+(.+)$/))) {
      const gr = g.groups.find((x) => x.id === m[1]);
      if (gr) gr.style = parseStyle(m[2]); else Object.assign(node(m[1]).style, parseStyle(m[2]));
      continue;
    }
    if ((m = line.match(/^linkStyle\s+([\d,\s]+|default)\s+(.+)$/))) {
      (g.linkStyles ||= []).push({ idx: m[1] === 'default' ? 'default' : m[1].split(',').map(Number), style: parseStyle(m[2]) });
      continue;
    }
    if (/^(click|accTitle|accDescr)/.test(line)) continue;
    // ノード・エッジの連鎖
    let r = readNodes(line);
    if (!r) return null;
    let prev = r.ids;
    let rest = r.rest;
    while (rest.trim()) {
      const lk = readLink(rest);
      if (!lk) return null;
      const nx = readNodes(lk.rest);
      if (!nx) return null;
      for (const a of prev) for (const b of nx.ids) g.edges.push({ from: a, to: b, type: lk.type, arrow: lk.arrow, both: lk.both, label: lk.label });
      prev = nx.ids; rest = nx.rest;
    }
  }
  for (const ls of g.linkStyles || []) {
    const idx = ls.idx === 'default' ? g.edges.map((_, k) => k) : ls.idx;
    for (const k of idx) if (g.edges[k]) g.edges[k].style = { ...(g.edges[k].style || {}), ...ls.style };
  }
  return {
    dir: g.dir,
    nodes: g.order.map((id) => g.nodes.get(id)),
    edges: g.edges,
    groups: g.groups,
    classDefs: g.classDefs,
  };
}

// ---------------------------------------------------------------- stateDiagram-v2
// 状態 → 角丸ノード、[*] → 開始/終了の黒丸、遷移ラベル → 折り返した札、state X { } → 枠
function wrapLabel(s, max = 20) {
  const words = String(s).replace(/\s*->\s*/g, ' → ').split(/\s+/).filter(Boolean);
  const out = [];
  let cur = '';
  const len = (t) => [...t].reduce((a, ch) => a + (ch.charCodeAt(0) > 0xff ? 2 : 1), 0) / 2;
  for (const w of words) {
    const joinable = !cur || /^[&＆]$/.test(cur.slice(-1)) === false;
    if (cur && (len(cur + ' ' + w) > max || /^(又は|&|→|\/)$/.test(w) && len(cur) > max * 0.5) && joinable) { out.push(cur); cur = w; }
    else cur = cur ? cur + ' ' + w : w;
  }
  if (cur) out.push(cur);
  return out;
}
export function parseStateDiagram(code) {
  const lines = code.replace(/\r/g, '').split('\n');
  let i = 0;
  while (i < lines.length && (!lines[i].trim() || /^\s*%%/.test(lines[i]))) i++;
  if (!/^stateDiagram(-v2)?\s*$/.test((lines[i] || '').trim())) return null;
  const nodes = new Map(); const order = []; const edges = []; const groups = []; const stack = [];
  let dir = 'TD';
  const node = (id, extra = {}) => {
    if (!nodes.has(id)) {
      nodes.set(id, { id, lines: [id], shape: 'round', classes: [], style: {}, group: stack.at(-1)?.id ?? null, ...extra });
      order.push(id);
      if (stack.length) stack.at(-1).children.push(id);
    }
    return nodes.get(id);
  };
  // 複合状態（state X { }）の名前は、宣言より前に参照されても枠として扱う
  const composite = new Set(lines.map((l) => (l.trim().match(/^state\s+(?:"[^"]+"\s+as\s+)?(\S+)\s*\{$/) || [])[1]).filter(Boolean));
  const ref = (name, side) => {
    if (name !== '[*]') return composite.has(name) ? name : node(name).id;
    const scope = stack.at(-1)?.id || 'root';
    const id = `__${side}_${scope}`;
    node(id, { lines: [], shape: side === 'start' ? 'start' : 'end' });
    return id;
  };
  for (i++; i < lines.length; i++) {
    const line = lines[i].replace(/%%.*$/, '').trim();
    if (!line) continue;
    let m;
    if ((m = line.match(/^direction\s+(\w+)/))) { if (!stack.length) dir = /LR|RL/.test(m[1]) ? 'LR' : 'TD'; else stack.at(-1).dir = m[1]; continue; }
    if ((m = line.match(/^state\s+"([^"]+)"\s+as\s+(\S+)\s*(\{)?$/))) {
      if (m[3]) { const g = { id: m[2], title: m[1], lines: [m[1]], children: [], parent: stack.at(-1)?.id ?? null, dir: null }; if (stack.length) stack.at(-1).children.push(g.id); groups.push(g); stack.push(g); }
      else node(m[2]).lines = labelLines(m[1]);
      continue;
    }
    if ((m = line.match(/^state\s+(\S+)\s*\{$/))) {
      const g = { id: m[1], title: m[1], lines: [m[1]], children: [], parent: stack.at(-1)?.id ?? null, dir: null };
      if (stack.length) stack.at(-1).children.push(g.id);
      groups.push(g); stack.push(g); continue;
    }
    if (line === '}') { stack.pop(); continue; }
    if (/^(note|end note|classDef|class |state .*<<)/.test(line)) continue;
    if ((m = line.match(/^(\S+)\s*-->\s*(\S+?)\s*(?::\s*(.*))?$/))) {
      const a = ref(m[1], 'start'), b = ref(m[2], 'end');
      edges.push({ from: a, to: b, type: 'normal', arrow: true, both: false, label: m[3] ? wrapLabel(m[3]) : null });
      continue;
    }
    if ((m = line.match(/^(\S+)\s*:\s*(.+)$/))) { const n = node(m[1]); n.lines = [m[1], ...labelLines(m[2])]; continue; }
    if ((m = line.match(/^(\S+)$/))) { node(m[1]); continue; }
  }
  return { dir, kind: 'state', nodes: order.map((id) => nodes.get(id)), edges, groups, classDefs: {} };
}
