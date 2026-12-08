// フローチャート描画（ブラウザ側で実行）
// tools/flow-parse.mjs が作ったグラフを ELK（elkjs）で配置し、工程フロー図風の SVG を返す。
//   window.renderFlow(graph, idPrefix) → Promise<string>
(function () {
  var FONT = '"IPAGothic","Noto Sans JP","Yu Gothic","Meiryo",sans-serif';
  var C = {
    ink: '#1f2937', line: '#4b5563', sub: '#6b7280', node: '#ffffff', stroke: '#4b5563',
    gate: '#eef0f3', term: '#1e293b', band: ['#ffffff', '#f5f6f8'], bandLine: '#d5d9df',
    group: '#9aa3ae', accent: '#2563eb', groupFill: 'rgba(250,250,251,0.6)', red: '#c0392b',
  };
  // classDef の色 → 図の配色（色相で振り分け）
  var PAL = {
    red: { fill: '#fff5f4', stroke: '#c0392b', text: '#a3271b', sub: '#b4493d' },
    orange: { fill: '#fff7ec', stroke: '#d9822b', text: '#7a4510', sub: '#8d5a26' },
    yellow: { fill: '#fffbea', stroke: '#c9a227', text: '#5c4a0c', sub: '#7a6520' },
    green: { fill: '#f1f9f3', stroke: '#2e8b57', text: '#1b5e38', sub: '#3d7a55' },
    blue: { fill: '#eff4ff', stroke: '#3b6fd8', text: '#1e3f8a', sub: '#4762a3' },
    purple: { fill: '#f6f1fb', stroke: '#8a5cb8', text: '#4d2c70', sub: '#6d4f8c' },
    gray: { fill: '#f3f4f6', stroke: '#8b939e', text: '#374151', sub: '#6b7280' },
  };
  function hex2hsl(h) {
    var m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(h || '').trim());
    if (!m) return null;
    var s = m[1]; if (s.length === 3) s = s.replace(/./g, '$&$&');
    var r = parseInt(s.slice(0, 2), 16) / 255, g = parseInt(s.slice(2, 4), 16) / 255, b = parseInt(s.slice(4, 6), 16) / 255;
    var mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2, d = mx - mn, hh = 0, ss = 0;
    if (d) {
      ss = d / (1 - Math.abs(2 * l - 1));
      hh = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
      hh = (hh * 60 + 360) % 360;
    }
    return { h: hh, s: ss, l: l };
  }
  function palOf(style) {
    var c = hex2hsl(style.stroke) || hex2hsl(style.fill);
    if (!c) return null;
    if (c.s < 0.15) return PAL.gray;
    var h = c.h;
    if (h < 18 || h >= 335) return PAL.red;
    if (h < 40) return PAL.orange;
    if (h < 65) return PAL.yellow;
    if (h < 170) return PAL.green;
    if (h < 255) return PAL.blue;
    return PAL.purple;
  }

  var cv = document.createElement('canvas').getContext('2d');
  function tw(text, size, bold) { cv.font = (bold ? 'bold ' : '') + size + 'px ' + FONT; return cv.measureText(text).width; }
  function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }

  var T = { title: 13, sub: 11, lh: 17, slh: 14.5, lab: 10.5 };

  // ノードの見た目と大きさを決める
  function prepNode(n, g) {
    var style = {};
    (n.classes || []).forEach(function (c) { Object.assign(style, g.classDefs[c] || {}); });
    Object.assign(style, n.style || {});
    n.pal = palOf(style);
    n.dashed = !!style['stroke-dasharray'] || (n.pal === PAL.red && (n.classes || []).some(function (c) { return /^(ng|err|error|abn|fail|nogo)/i.test(c); }));
    n.strong = parseFloat(style['stroke-width']) >= 2;
    var lines = n.lines.length ? n.lines : [''];
    if (n.shape === 'start' || n.shape === 'end') {
      n.kind = n.shape; n.w = n.h = 20; n.lines = []; return;
    }
    if (n.shape === 'diamond' || n.shape === 'hexagon') {
      n.kind = 'gate';
      var w = 0; lines.forEach(function (l) { w = Math.max(w, tw(l, 12.5, true)); });
      var th = lines.length * 16;
      var H = Math.max(54, th + 34);
      n.w = Math.ceil(Math.max(110, (w + 14) / (1 - th / H) + 4)); n.h = H;
    } else if (n.shape === 'stadium' || n.shape === 'circle') {
      n.kind = 'term';
      var w2 = 0; lines.forEach(function (l) { w2 = Math.max(w2, tw(l, 13, true)); });
      n.w = Math.ceil(Math.max(110, w2 + 44)); n.h = Math.max(38, lines.length * 17 + 18);
    } else {
      n.kind = n.shape === 'cylinder' ? 'db' : 'box';
      var w3 = tw(lines[0], T.title, true);
      for (var i = 1; i < lines.length; i++) w3 = Math.max(w3, tw(lines[i], T.sub, false));
      n.w = Math.ceil(Math.max(120, w3 + 30));
      n.h = Math.ceil(T.lh + (lines.length - 1) * T.slh + 20 + (n.kind === 'db' ? 10 : 0));
    }
    n.lines = lines;
  }

  window.renderFlow = function (g, P) {
    var TD = g.dir === 'TD';
    var byId = {}; g.nodes.forEach(function (n) { byId[n.id] = n; prepNode(n, g); });
    var groupById = {}; g.groups.forEach(function (gr) { groupById[gr.id] = gr; });
    var isGroup = function (id) { return !!groupById[id]; };

    // ---- 帯（フェーズ）表示にするか
    var top = g.groups.filter(function (gr) { return !gr.parent; });
    var band = TD && top.length >= 2 && top.length === g.groups.length &&
      g.groups.every(function (gr) { return !gr.dir || /^(TD|TB)$/.test(gr.dir); }) &&
      g.nodes.every(function (n) { return n.group; });
    var partOf = {};
    if (band) {
      // 帯の順序: グループ間エッジのトポロジカル順（無ければ記述順）
      var order = top.map(function (gr) { return gr.id; });
      var gEdges = [];
      g.edges.forEach(function (e) {
        var a = isGroup(e.from) ? e.from : byId[e.from] && byId[e.from].group;
        var b = isGroup(e.to) ? e.to : byId[e.to] && byId[e.to].group;
        if (a && b && a !== b) gEdges.push([a, b]);
      });
      var placed = [], left = order.slice();
      while (left.length) {
        var pick = left.find(function (x) { return !gEdges.some(function (ed) { return ed[1] === x && left.indexOf(ed[0]) >= 0 && ed[0] !== x; }); }) || left[0];
        placed.push(pick); left.splice(left.indexOf(pick), 1);
      }
      top = placed.map(function (id) { return groupById[id]; });
      top.forEach(function (gr, k) { gr.k = k; });
      g.nodes.forEach(function (n) { partOf[n.id] = groupById[n.group].k; });
    }

    // ---- ELK グラフ
    var sep = !band && g.groups.some(function (gr) { return gr.dir && ((/^(LR|RL)$/.test(gr.dir)) === TD); });
    if (sep) {
      // グループごとに向きを変える場合は、グループをまたぐノード間エッジが無いことが条件
      var cont = function (id) { return byId[id] ? byId[id].group : groupById[id] ? groupById[id].parent : null; };
      sep = g.edges.every(function (e) { return cont(e.from) === cont(e.to); });
    }
    var branchCount = {};
    (function () {
      var seen = {}, ord = {};
      g.nodes.forEach(function (n, i) { ord[n.id] = i; });
      g.edges.forEach(function (e) {
        if (!byId[e.from] || e.type === 'invisible' || e.both || !e.arrow) return;
        var back = byId[e.to] && ord[e.to] <= ord[e.from];
        var c = seen[e.from] = (seen[e.from] || 0) + 1;
        if (!(c === 1 && !back)) branchCount[e.from] = (branchCount[e.from] || 0) + 1;
      });
    })();
    var nodeTD = function (n) {
      var gr = n.group && groupById[n.group];
      if (sep && gr && gr.dir) return !/^(LR|RL)$/.test(gr.dir);
      return TD;
    };
    var STATE = g.kind === 'state';
    var legend = [];
    var CIRC = '①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳'.split('');
    var mkPorts = function (n) {
      if (STATE) return null; // 状態遷移図は双方向の遷移が多いため、出入り位置は ELK に任せる
      var TD = nodeTD(n);
      // 全ノードに固定ポート: N=入力、S=主出力、E=分岐出力、R=戻り入力（ひし形は頂点）
      var gate = n.kind === 'gate';
      var ey = gate ? n.h / 2 : n.h / 2 + 6, ry = gate ? n.h / 2 : n.h / 2 - 6;
      var ex = gate ? n.w / 2 : n.w / 2;
      var pts = TD
        ? { N: [n.w / 2, 0, 'NORTH'], S: [n.w / 2, n.h, 'SOUTH'], E: [n.w, ey, 'EAST'], R: [n.w, gate ? n.h / 2 : ry, 'EAST'], W: [0, n.h / 2, 'WEST'] }
        : { N: [0, n.h / 2, 'WEST'], S: [n.w, n.h / 2, 'EAST'], E: [ex, n.h, 'SOUTH'], R: [gate ? n.w / 2 : n.w / 2 + 8, n.h, 'SOUTH'], W: [n.w / 2, 0, 'NORTH'] };
      var nb = branchCount[n.id] || 0;
      for (var j = 1; j <= nb; j++) {
        if (gate) pts['E' + j] = j === 2 && nb >= 2 ? pts.W : pts.E;
        else {
          var off = (j - (nb + 1) / 2) * Math.min(9, (TD ? n.h : n.w) / (nb + 1));
          pts['E' + j] = TD ? [n.w, n.h / 2 + off + 6, 'EAST'] : [n.w / 2 + off + 8, n.h, 'SOUTH'];
        }
      }
      return Object.keys(pts).map(function (k) {
        return { id: n.id + '__' + k, x: pts[k][0], y: pts[k][1], width: 0, height: 0, layoutOptions: { 'elk.port.side': pts[k][2] } };
      });
    };
    var elkNode = function (n) {
      var o = { id: n.id, width: n.w, height: n.h };
      var ports = mkPorts(n);
      if (ports) { o.ports = ports; o.layoutOptions = { 'elk.portConstraints': 'FIXED_POS' }; }
      if (band) o.layoutOptions = Object.assign(o.layoutOptions || {}, { 'elk.partitioning.partition': String(partOf[n.id]) });
      return o;
    };
    // ポート割当: 各ノードの出力のうち 1本目=S、2本目以降=E。記述順で前のノードへ戻るエッジは R へ入れる
    var outIdx = {}, ordIdx = {}, bIdx = {};
    g.nodes.forEach(function (n, i) { ordIdx[n.id] = i; });
    var edges = g.edges.filter(function (e) { return byId[e.from] || isGroup(e.from); }).map(function (e, k) {
      var src = e.from, dst = e.to;
      var a = byId[e.from], b = byId[e.to];
      var back = a && b && ordIdx[b.id] <= ordIdx[a.id];
      if (!STATE && a && e.type !== 'invisible' && !e.both && e.arrow) {
        var c = outIdx[a.id] = (outIdx[a.id] || 0) + 1;
        src = a.id + '__' + (c === 1 && !back ? 'S' : 'E' + (++bIdx[a.id] || (bIdx[a.id] = 1)));
        if (b) dst = b.id + '__' + (back ? 'R' : 'N');
      }
      e.k = k;
      var o = { id: P + 'e' + k, sources: [src], targets: [dst] };
      // 状態遷移図の長い遷移条件は番号札にして、条件は図の横の一覧に回す
      if (STATE && e.label && e.label.length && e.type !== 'invisible' && !(byId[e.from] && byId[e.from].kind === 'start')) {
        legend.push({ no: legend.length + 1, from: e.from, to: e.to, text: e.label.join(' ') });
        e.num = legend.length;
        e.label = [CIRC[e.num - 1] || String(e.num)];
      }
      if (e.label && e.label.length && e.type !== 'invisible') {
        var lw = 0; e.label.forEach(function (l) { lw = Math.max(lw, tw(l, T.lab, false)); });
        o.labels = e.num ? [{ text: String(e.num), width: 22, height: 22 }] : [{ text: e.label.join('\n'), width: Math.ceil(lw + 12), height: 4 + e.label.length * 13 }];
      }
      // 主経路（各ノードの最初の出力）はまっすぐ通す
      var first = !g.edges.slice(0, k).some(function (x) { return x.from === e.from && x.type !== 'invisible'; });
      o.layoutOptions = { 'elk.layered.priority.straightness': first ? '10' : '1', 'elk.layered.priority.direction': first ? '10' : '1' };
      return o;
    });
    if (band) edges = edges.filter(function (e, k) { var ge = g.edges[k]; return !(isGroup(ge.from) || isGroup(ge.to)); });

    var root = {
      id: 'root',
      layoutOptions: {
        'elk.algorithm': 'layered',
        'elk.direction': TD ? 'DOWN' : 'RIGHT',
        'elk.edgeRouting': 'ORTHOGONAL',
        'elk.json.edgeCoords': 'ROOT',
        'elk.json.shapeCoords': 'ROOT',
        'elk.spacing.nodeNode': '30',
        'elk.layered.spacing.nodeNodeBetweenLayers': '42',
        'elk.spacing.edgeNode': '16',
        'elk.spacing.edgeEdge': '12',
        'elk.layered.spacing.edgeNodeBetweenLayers': '16',
        'elk.layered.spacing.edgeEdgeBetweenLayers': '10',
        'elk.spacing.edgeLabel': '4',
        'elk.edgeLabels.placement': 'CENTER',
        'elk.layered.nodePlacement.strategy': 'NETWORK_SIMPLEX',
        'elk.layered.nodePlacement.bk.fixedAlignment': 'BALANCED',
        'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES',
        'elk.layered.crossingMinimization.forceNodeModelOrder': 'false',
        'elk.layered.mergeEdges': 'false',
        'elk.layered.feedbackEdges': 'true',
        'elk.layered.unnecessaryBendpoints': 'false',
        'elk.layered.cycleBreaking.strategy': STATE ? 'DEPTH_FIRST' : 'MODEL_ORDER',
        'elk.padding': '[top=12,left=12,bottom=12,right=12]',
      },
      children: [], edges: edges,
    };
    if (STATE) root.layoutOptions['elk.layered.spacing.nodeNodeBetweenLayers'] = '26';
    if (band) { root.layoutOptions['elk.partitioning.activate'] = 'true'; root.layoutOptions['elk.separateConnectedComponents'] = 'false'; }

    // 入れ子（帯表示でない場合はサブグラフを複合ノードに）
    if (!band && g.groups.length) root.layoutOptions['elk.hierarchyHandling'] = sep ? 'SEPARATE_CHILDREN' : 'INCLUDE_CHILDREN';
    var containers = { root: root };
    var gNode = function (gr) {
      if (containers[gr.id]) return containers[gr.id];
      var parent = gr.parent ? gNode(groupById[gr.parent]) : root;
      var ttl = gr.title ? Math.ceil(tw(gr.title, 12, true)) : 0;
      var o = { id: gr.id, children: [], layoutOptions: { 'elk.padding': '[top=' + (gr.title ? 34 : 14) + ',left=14,bottom=14,right=14]', 'elk.nodeSize.minimum': '(' + (ttl + 30) + ',40)', 'elk.nodeSize.constraints': 'MINIMUM_SIZE' } };
      if (sep && gr.dir) o.layoutOptions['elk.direction'] = /^(LR|RL)$/.test(gr.dir) ? 'RIGHT' : 'DOWN';
      parent.children.push(o);
      return (containers[gr.id] = o);
    };
    if (!band) g.groups.forEach(gNode);
    if (sep) {
      root.edges = edges.filter(function (o, k) {
        var ge = g.edges.filter(function (e) { return byId[e.from] || isGroup(e.from); })[k];
        var c = byId[ge.from] ? byId[ge.from].group : null;
        if (c && containers[c]) { (containers[c].edges = containers[c].edges || []).push(o); return false; }
        return true;
      });
    }
    g.nodes.forEach(function (n) {
      var parent = !band && n.group ? containers[n.group] : root;
      parent.children.push(elkNode(n));
    });

    var elk = new ELK();
    return elk.layout(root).then(function (res) {
      // ---- 座標の収集
      var pos = {};
      (function walk(node) {
        (node.children || []).forEach(function (c) { pos[c.id] = c; walk(c); });
      })(res);
      var allEdges = [];
      (function walkE(node) {
        (node.edges || []).forEach(function (e) { allEdges.push(e); });
        (node.children || []).forEach(walkE);
      })(res);
      var W = res.width, H = res.height;
      var ox = 0, oy = 0; // 帯ラベル分のずらし
      var out = [];

      // ---- 帯
      var LABW = 150, bandCount = 0;
      if (band) {
        ox = LABW;
        var ext = top.map(function (gr) {
          var a = Infinity, b = -Infinity;
          g.nodes.forEach(function (n) { if (n.group === gr.id) { var p = pos[n.id]; a = Math.min(a, p.y); b = Math.max(b, p.y + p.height); } });
          return [a, b];
        });
        var bounds = [0];
        for (var k = 1; k < ext.length; k++) bounds.push((ext[k - 1][1] + ext[k][0]) / 2);
        bounds.push(H);
        var BW = W + LABW;
        top.forEach(function (gr, k) {
          var y0 = bounds[k], y1 = bounds[k + 1];
          out.push('<rect x="0.5" y="' + (y0 + 0.5) + '" width="' + (BW - 1) + '" height="' + (y1 - y0) + '" fill="' + C.band[k % 2] + '" stroke="' + C.bandLine + '"/>');
          var lines = labelWrap(gr.lines && gr.lines.length ? gr.lines : [gr.id]);
          lines.forEach(function (li, i) {
            var sub = li[1] > 0;
            out.push('<text x="12" y="' + (y0 + 22 + i * 15) + '" font-size="' + (sub ? 10.5 : 12.5) + '" ' + (sub ? 'fill="' + C.sub + '"' : 'font-weight="bold" fill="' + C.ink + '"') + '>' + esc(li[0]) + '</text>');
          });
        });
        W = BW;
        bandCount = out.length;
      }

      // ---- サブグラフ（枠）
      if (!band) {
        g.groups.forEach(function (gr) {
          var p = pos[gr.id]; if (!p) return;
          var st = gr.style || {}; var gp = palOf(Object.assign({}, (gr.classes || []).reduce(function (a, c) { return Object.assign(a, g.classDefs[c] || {}); }, {}), st));
          out.push('<rect x="' + p.x + '" y="' + p.y + '" width="' + p.width + '" height="' + p.height + '" rx="8" fill="' + (gp ? gp.fill : C.groupFill) + '" stroke="' + (gp ? gp.stroke : C.group) + '" stroke-width="1.1" stroke-dasharray="5 4"/>');
          if (gr.title) out.push('<text x="' + (p.x + 12) + '" y="' + (p.y + 20) + '" font-size="12" font-weight="bold" fill="' + (gp ? gp.text : '#4b5563') + '">' + esc(gr.title) + '</text>');
        });
      }

      // ---- エッジ
      var markers = {};
      var labelsOut = [];
      allEdges.forEach(function (re) {
        var k = +re.id.slice(P.length + 1);
        var e = g.edges[k];
        if (!e || e.type === 'invisible') return;
        var to = byId[e.to];
        var st = e.style || {};
        var col = st.stroke || (to && to.pal === PAL.red ? C.red : C.line);
        var sw = st['stroke-width'] ? parseFloat(st['stroke-width']) : e.type === 'thick' ? 2.4 : 1.3;
        (re.sections || []).forEach(function (s) {
          var pts = [s.startPoint].concat(s.bendPoints || [], [s.endPoint]);
          var mk = '';
          if (e.arrow) { markers[col] = 1; mk = ' marker-end="url(#' + P + 'a' + col.replace('#', '') + ')"'; }
          if (e.both) mk += ' marker-start="url(#' + P + 's' + col.replace('#', '') + ')"';
          out.push('<path d="' + roundPath(pts, 5) + '" fill="none" stroke="' + col + '" stroke-width="' + sw + '"' + (e.type === 'dotted' ? ' stroke-dasharray="5 4"' : '') + mk + '/>');
        });
        (re.labels || []).forEach(function (l) {
          if (e.num) {
            var r = 10, lx = l.x + l.width / 2, ly = l.y + l.height / 2;
            labelsOut.push('<g><circle cx="' + lx + '" cy="' + ly + '" r="' + r + '" fill="#fff" stroke="' + C.accent + '" stroke-width="1.3"/><text x="' + lx + '" y="' + (ly + 4.5) + '" text-anchor="middle" font-size="12.5" font-weight="bold" fill="' + C.accent + '">' + e.num + '</text></g>');
            return;
          }
          labelsOut.push('<g><rect x="' + l.x + '" y="' + l.y + '" width="' + l.width + '" height="' + l.height + '" rx="2" fill="#fff" stroke="' + col + '" stroke-width="0.8"/>' +
            l.text.split('\n').map(function (t, i) { return '<text x="' + (l.x + l.width / 2) + '" y="' + (l.y + 12.3 + i * 13) + '" text-anchor="middle" font-size="' + T.lab + '" fill="' + (col === C.line ? C.ink : col) + '">' + esc(t) + '</text>'; }).join('') + '</g>');
        });
      });

      // ---- ノード
      var nodesOut = [];
      g.nodes.forEach(function (n) {
        var p = pos[n.id]; if (!p) return;
        var x = p.x, y = p.y, w = p.width, h = p.height, cx = x + w / 2, cy = y + h / 2;
        var pal = n.pal;
        var stroke = pal ? pal.stroke : C.stroke, sw = n.strong ? 2 : 1.3, dash = n.dashed ? ' stroke-dasharray="5 3"' : '';
        if (n.kind === 'gate') {
          nodesOut.push('<polygon points="' + cx + ',' + y + ' ' + (x + w) + ',' + cy + ' ' + cx + ',' + (y + h) + ' ' + x + ',' + cy + '" fill="' + (pal ? pal.fill : C.gate) + '" stroke="' + stroke + '" stroke-width="' + sw + '"' + dash + '/>');
          var y0 = cy - (n.lines.length * 16) / 2 + 12;
          n.lines.forEach(function (l, i) {
            nodesOut.push('<text x="' + cx + '" y="' + (y0 + i * 16) + '" text-anchor="middle" font-size="12.5" font-weight="bold" fill="' + (pal ? pal.text : C.ink) + '">' + esc(l) + '</text>');
          });
        } else if (n.kind === 'start') {
          nodesOut.push('<circle cx="' + cx + '" cy="' + cy + '" r="9" fill="' + C.term + '"/>');
        } else if (n.kind === 'end') {
          nodesOut.push('<circle cx="' + cx + '" cy="' + cy + '" r="9" fill="#fff" stroke="' + C.term + '" stroke-width="1.5"/><circle cx="' + cx + '" cy="' + cy + '" r="5.5" fill="' + C.term + '"/>');
        } else if (n.kind === 'term') {
          var fillT = pal ? pal.stroke : C.term;
          nodesOut.push('<rect x="' + x + '" y="' + y + '" width="' + w + '" height="' + h + '" rx="' + Math.min(h / 2, 19) + '" fill="' + fillT + '"/>');
          var y1 = cy - (n.lines.length * 17) / 2 + 13;
          n.lines.forEach(function (l, i) {
            nodesOut.push('<text x="' + cx + '" y="' + (y1 + i * 17) + '" text-anchor="middle" font-size="13" font-weight="bold" fill="#fff">' + esc(l) + '</text>');
          });
        } else {
          if (n.kind === 'db') {
            nodesOut.push('<path d="M' + x + ',' + (y + 5) + ' a' + w / 2 + ',5 0 0,0 ' + w + ',0 v' + (h - 10) + ' a' + w / 2 + ',5 0 0,1 ' + -w + ',0 z" fill="' + (pal ? pal.fill : C.node) + '" stroke="' + stroke + '" stroke-width="' + sw + '"/>');
            nodesOut.push('<ellipse cx="' + cx + '" cy="' + (y + 5) + '" rx="' + w / 2 + '" ry="5" fill="' + (pal ? pal.fill : C.node) + '" stroke="' + stroke + '" stroke-width="' + sw + '"/>');
          } else {
            nodesOut.push('<rect x="' + x + '" y="' + y + '" width="' + w + '" height="' + h + '" rx="' + (n.shape === 'round' ? 8 : 2) + '" fill="' + (pal ? pal.fill : C.node) + '" stroke="' + stroke + '" stroke-width="' + sw + '"' + dash + '/>');
          }
          var th = T.lh + (n.lines.length - 1) * T.slh;
          var yy = cy - th / 2 + 13 + (n.kind === 'db' ? 4 : 0);
          n.lines.forEach(function (l, i) {
            var first = i === 0;
            nodesOut.push('<text x="' + cx + '" y="' + (first ? yy : yy + T.lh + (i - 1) * T.slh - 1) + '" text-anchor="middle" font-size="' + (first ? T.title : T.sub) + '"' +
              (first ? ' font-weight="bold" fill="' + (pal ? pal.text : C.ink) + '"' : ' fill="' + (pal ? pal.sub : C.sub) + '"') + '>' + esc(l) + '</text>');
          });
        }
      });

      var defs = Object.keys(markers).map(function (c) {
        var id = c.replace('#', '');
        return '<marker id="' + P + 'a' + id + '" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,1 L9,5 L0,9 z" fill="' + c + '"/></marker>' +
          '<marker id="' + P + 's' + id + '" viewBox="0 0 10 10" refX="1" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M10,1 L1,5 L10,9 z" fill="' + c + '"/></marker>';
      }).join('');
      return assemble();

      function assemble() {
        var bgParts = band ? out.slice(0, bandCount) : [];
        var rest = band ? out.slice(bandCount) : out;
        var leg = '';
        if (legend.length) {
          // 遷移条件の一覧（図の右側）
          var name = function (id) { var n = byId[id]; return !n ? id : n.kind === 'start' ? '開始' : n.kind === 'end' ? '終了' : n.lines.join(' '); };
          var LX = W + 28, y = 26, LW = 0, rows = [];
          legend.forEach(function (it) {
            var head = name(it.from) + ' → ' + name(it.to);
            var cond = wrapText(it.text, 330, 11.5);
            rows.push({ it: it, head: head, cond: cond, y: y });
            LW = Math.max(LW, tw(head, 12, true) + 34, 360);
            y += 20 + cond.length * 15 + 8;
          });
          leg += '<text x="' + LX + '" y="16" font-size="12" font-weight="bold" fill="' + C.sub + '">遷移条件</text>';
          rows.forEach(function (r) {
            leg += '<circle cx="' + (LX + 10) + '" cy="' + (r.y + 14) + '" r="10" fill="#fff" stroke="' + C.accent + '" stroke-width="1.3"/><text x="' + (LX + 10) + '" y="' + (r.y + 18.5) + '" text-anchor="middle" font-size="12.5" font-weight="bold" fill="' + C.accent + '">' + r.it.no + '</text>';
            leg += '<text x="' + (LX + 28) + '" y="' + (r.y + 18) + '" font-size="12" font-weight="bold" fill="' + C.ink + '">' + esc(r.head) + '</text>';
            r.cond.forEach(function (c, k) { leg += '<text x="' + (LX + 28) + '" y="' + (r.y + 35 + k * 15) + '" font-size="11.5" fill="' + C.sub + '">' + esc(c) + '</text>'; });
            leg += '<line x1="' + LX + '" x2="' + (LX + LW) + '" y1="' + (r.y + 20 + r.cond.length * 15 + 12) + '" y2="' + (r.y + 20 + r.cond.length * 15 + 12) + '" stroke="#e5e7eb"/>';
          });
          W = LX + LW + 10; H = Math.max(H, y + 10);
        }
        return '<svg xmlns="http://www.w3.org/2000/svg" class="flow" viewBox="0 0 ' + Math.ceil(W) + ' ' + Math.ceil(H) + '" width="' + Math.ceil(W) + '" height="' + Math.ceil(H) + '" font-family="' + FONT.replace(/"/g, '') + '">' +
          '<defs>' + defs + '</defs>' + bgParts.join('') +
          '<g transform="translate(' + ox + ',0)">' + rest.join('') + nodesOut.join('') + labelsOut.join('') + '</g>' + leg + '</svg>';
      }
    });
  };

  function wrapText(text, maxW, size) {
    var out = [], cur = '';
    Array.from(String(text)).forEach(function (ch) {
      if (tw(cur + ch, size, false) > maxW) {
        var cut = Math.max(cur.lastIndexOf(' '), cur.lastIndexOf('、'));
        if (cut > cur.length * 0.5) { out.push(cur.slice(0, cut + 1).trim()); cur = cur.slice(cut + 1); }
        else { out.push(cur); cur = ''; }
      }
      cur += ch;
    });
    if (cur.trim()) out.push(cur.trim());
    return out;
  }
  function labelWrap(lines) {
    // 帯ラベル: 1行目=見出し、2行目以降=補足（幅に収まるよう折返し）
    var out = [];
    lines.forEach(function (l, i) {
      var size = i ? 10.5 : 12.5, cur = '';
      Array.from(l).forEach(function (ch) {
        if (tw(cur + ch, size, !i) > 128) { out.push([cur, i]); cur = ''; }
        cur += ch;
      });
      if (cur) out.push([cur, i]);
    });
    return out;
  }
  function roundPath(pts, r) {
    var d = 'M' + pts[0].x + ',' + pts[0].y;
    for (var i = 1; i < pts.length; i++) {
      var p = pts[i];
      if (i < pts.length - 1) {
        var a = pts[i - 1], b = pts[i + 1];
        var l1 = Math.hypot(p.x - a.x, p.y - a.y), l2 = Math.hypot(b.x - p.x, b.y - p.y);
        var rr = Math.min(r, l1 / 2, l2 / 2);
        if (rr > 0.5) {
          var p1 = { x: p.x - (p.x - a.x) / l1 * rr, y: p.y - (p.y - a.y) / l1 * rr };
          var p2 = { x: p.x + (b.x - p.x) / l2 * rr, y: p.y + (b.y - p.y) / l2 * rr };
          d += ' L' + p1.x + ',' + p1.y + ' Q' + p.x + ',' + p.y + ' ' + p2.x + ',' + p2.y;
          continue;
        }
      }
      d += ' L' + p.x + ',' + p.y;
    }
    return d;
  }
})();
