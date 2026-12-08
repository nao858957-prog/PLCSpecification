// 閲覧用スクリプト: 表の絞り込み / 図の拡大表示 / 目次の現在位置ハイライト
(function () {
  // 表の絞り込み
  document.querySelectorAll('input[data-filter]').forEach(function (inp) {
    var table = document.getElementById(inp.dataset.filter);
    var rows = Array.prototype.slice.call(table.tBodies[0].rows);
    var hit = inp.parentNode.querySelector('.hit');
    inp.addEventListener('input', function () {
      var words = inp.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
      var n = 0;
      rows.forEach(function (r) {
        var t = r.textContent.toLowerCase();
        var ok = words.every(function (w) { return t.indexOf(w) >= 0; });
        r.style.display = ok ? '' : 'none';
        if (ok) n++;
      });
      hit.textContent = words.length ? n + ' / ' + rows.length + ' 件' : '';
    });
  });

  // 図の拡大表示（ホイールで拡大縮小・ドラッグで移動）
  var zoom = document.getElementById('zoom');
  var body = zoom.querySelector('.zoom-body');
  var s = 1, x = 0, y = 0, svg = null, drag = null;
  function apply() { if (svg) svg.style.transform = 'translate(' + x + 'px,' + y + 'px) scale(' + s + ')'; }
  function close() { zoom.hidden = true; body.innerHTML = ''; svg = null; }
  document.querySelectorAll('figure.diagram:not(.error)').forEach(function (fig) {
    fig.addEventListener('click', function () {
      var src = fig.querySelector('svg'); if (!src) return;
      svg = src.cloneNode(true); svg.removeAttribute('style');
      body.innerHTML = ''; body.appendChild(svg); zoom.hidden = false;
      var bw = body.clientWidth, bh = body.clientHeight, b = src.getBoundingClientRect();
      svg.setAttribute('width', b.width); svg.setAttribute('height', b.height);
      s = Math.min(bw / b.width, bh / b.height) * 0.95; x = (bw - b.width * s) / 2; y = (bh - b.height * s) / 2; apply();
    });
  });
  body.addEventListener('wheel', function (e) {
    e.preventDefault();
    var r = body.getBoundingClientRect(), mx = e.clientX - r.left, my = e.clientY - r.top;
    var k = e.deltaY < 0 ? 1.15 : 1 / 1.15;
    x = mx - (mx - x) * k; y = my - (my - y) * k; s *= k; apply();
  }, { passive: false });
  body.addEventListener('mousedown', function (e) { drag = { x: e.clientX - x, y: e.clientY - y }; });
  window.addEventListener('mousemove', function (e) { if (drag) { x = e.clientX - drag.x; y = e.clientY - drag.y; apply(); } });
  window.addEventListener('mouseup', function () { drag = null; });
  zoom.addEventListener('click', function (e) { if (e.target === zoom || e.target.classList.contains('zoom-bar')) close(); });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') close(); });

  // 目次の検索
  var tf = document.getElementById('toc-filter');
  if (tf) tf.addEventListener('input', function () {
    var w = tf.value.trim().toLowerCase();
    document.querySelectorAll('.side .toc li').forEach(function (li) {
      li.classList.toggle('hide', !!w && li.textContent.toLowerCase().indexOf(w) < 0);
    });
  });

  // 目次の現在位置
  var links = {};
  document.querySelectorAll('.side .toc a').forEach(function (a) { links[a.getAttribute('href').slice(1)] = a; });
  if ('IntersectionObserver' in window) {
    var io = new IntersectionObserver(function (es) {
      es.forEach(function (en) {
        if (en.isIntersecting && links[en.target.id]) {
          document.querySelectorAll('.side .toc a.active').forEach(function (a) { a.classList.remove('active'); });
          links[en.target.id].classList.add('active');
          links[en.target.id].scrollIntoView({ block: 'nearest' });
        }
      });
    }, { rootMargin: '0px 0px -80% 0px' });
    document.querySelectorAll('main h1[id], main h2[id], main h3[id]').forEach(function (h) { io.observe(h); });
  }
})();
