// Token Launch Radar dashboard: renders window.RADAR (written by main.ts) with no network.
(function () {
  'use strict';
  var R = window.RADAR;
  var $ = function (id) { return document.getElementById(id); };

  function usd(n) {
    if (n === null || n === undefined) return '—';
    var a = Math.abs(n);
    if (a >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (a >= 1e6) return '$' + (n / 1e6).toFixed(1) + 'M';
    if (a >= 1e3) return '$' + (n / 1e3).toFixed(1) + 'K';
    return '$' + Math.round(n);
  }
  function pct(x, digits) {
    if (x === null || x === undefined) return '—';
    return (x > 0 ? '+' : '') + x.toFixed(digits === undefined ? 1 : digits) + '%';
  }
  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  // ---- header, integrity strip, methodology ----
  $('meta').textContent = 'Snapshot ' + R.as_of + ' · ' + R.source.replace('DefiLlama ', '') +
    ' · floor $' + (R.floor / 1e6) + 'M · ' + R.board_size + ' board rows (' + R.watchlist_size +
    ' watchlist + ' + R.early_size + ' early) · model ' + R.model_version;

  var I = R.integrity;
  $('strip').innerHTML = [
    '<span class="chip">INTEGRITY — snapshot as read, nothing imputed silently</span>',
    '<span class="chip">protocols <b>' + I.protocols + '</b></span>',
    '<span class="chip">records no token <b>' + I.pre_token + '</b></span>',
    '<span class="chip">token record <b>' + I.with_token_record + '</b></span>',
    '<span class="chip warn">7d change missing <b>' + I.missing_growth + '</b></span>',
    '<span class="chip warn">listing date missing <b>' + I.missing_age + '</b></span>',
    '<span class="chip warn">extreme moves (|7d| &gt; 200%) <b>' + I.extreme_moves + '</b></span>',
    '<span class="chip">flags: GROWTH_MISSING · AGE_MISSING · EXTREME_MOVE · THIN_PEERS · FEW_CATEGORY_PEERS</span>'
  ].join('');

  $('multNote').textContent = R.peer_note + ' Momentum and age factors are computed per row from the snapshot only.';
  var V = R.validation;
  function vrow(label, v) {
    return '<tr><td>' + label + '</td><td>' + v.n + '</td><td>' + v.median_abs_log10_err +
      '</td><td>' + (v.within_3x * 100).toFixed(1) + '%</td></tr>';
  }
  $('validTable').innerHTML = '<tr><th>Split</th><th>Peers tested</th><th>Median |log10 err|</th><th>Within 3&times;</th></tr>' +
    vrow('A · fit even categories, predict odd', V.A_fit_even_predict_odd) +
    vrow('A · fit odd categories, predict even', V.A_fit_odd_predict_even) +
    vrow('B · fit older half, predict newer', V.B_fit_older_predict_newer) +
    vrow('B · fit newer half, predict older', V.B_fit_newer_predict_older);
  var T = R.thresholds;
  $('thresholds').textContent = 'FARM when expected value ≥ ' + usd(T.farm_min_ev) +
    ' and estimated cost ≤ $' + T.farm_max_cost + '. WAIT when expected value ≥ ' + usd(T.wait_min_ev) +
    '. Otherwise SKIP. Expected value = token odds × implied value, so the odds are already inside the verdict.';
  $('gasNote').textContent = R.gas_note;

  // ---- filters ----
  var cats = [], chains = [];
  R.rows.forEach(function (r) {
    if (cats.indexOf(r.category) < 0) cats.push(r.category);
    r.chains.forEach(function (c) { if (chains.indexOf(c) < 0) chains.push(c); });
  });
  cats.sort(); chains.sort();
  cats.forEach(function (c) {
    var o = document.createElement('option'); o.value = c || ''; o.textContent = c || '(no category)'; $('fCat').appendChild(o);
  });
  chains.forEach(function (c) {
    var o = document.createElement('option'); o.value = c; o.textContent = c; $('fChain').appendChild(o);
  });

  var sortKey = 'rank', sortDir = 1;
  function val(r, k) {
    switch (k) {
      case 'rank': return r.rank;
      case 'name': return r.name.toLowerCase();
      case 'category': return (r.category || '').toLowerCase();
      case 'chains': return (r.chains[0] || '').toLowerCase();
      case 'tvl': return r.tvl;
      case 'chg': return r.chg === null ? -Infinity : r.chg;
      case 'age': return r.age === null ? -Infinity : r.age;
      case 'mult': return r.mult;
      case 'odds': return r.odds;
      case 'implied': return r.implied;
      case 'ev': return r.ev;
      case 'cost': return r.cost;
      case 'verdict': return { FARM: 0, WAIT: 1, SKIP: 2 }[r.verdict];
    }
    return 0;
  }
  function filtered() {
    var q = $('q').value.trim().toLowerCase();
    var cat = $('fCat').value, ch = $('fChain').value, vd = $('fVerdict').value, li = $('fList').value;
    var mo = parseFloat($('fOdds').value) || 0;
    return R.rows.filter(function (r) {
      if (q && r.name.toLowerCase().indexOf(q) < 0 && r.slug.toLowerCase().indexOf(q) < 0) return false;
      if (cat && (r.category || '') !== cat) return false;
      if (ch && r.chains.indexOf(ch) < 0) return false;
      if (vd && r.verdict !== vd) return false;
      if (li === 'watch' && !r.watch) return false;
      if (li === 'early' && r.watch) return false;
      if (r.odds * 100 < mo) return false;
      return true;
    });
  }
  function render() {
    var list = filtered().slice();
    list.sort(function (a, b) {
      var va = val(a, sortKey), vb = val(b, sortKey);
      if (va < vb) return -sortDir;
      if (va > vb) return sortDir;
      return a.rank - b.rank;
    });
    $('count').textContent = list.length + ' of ' + R.rows.length + ' rows';
    $('rows').innerHTML = list.map(function (r) {
      var flags = r.flags.map(function (f) { return '<span class="flag">' + f + '</span>'; }).join('');
      var bar = '<span class="oddsbar"><i style="width:' + Math.round(r.odds * 100) + '%"></i></span>';
      return '<tr data-slug="' + esc(r.slug) + '">' +
        '<td class="num">' + r.rank + '</td>' +
        '<td class="name"><b>' + esc(r.name) + '</b><span>' + esc(r.slug) + (r.watch ? ' · watchlist' : ' · early') + '</span></td>' +
        '<td>' + esc(r.category || '—') + '</td>' +
        '<td>' + esc(r.chains.slice(0, 1).join(', ')) + (r.chains.length > 1 ? ' +' + (r.chains.length - 1) : '') + '</td>' +
        '<td class="num">' + usd(r.tvl) + '</td>' +
        '<td class="num">' + pct(r.chg) + '</td>' +
        '<td class="num">' + (r.age === null ? '—' : r.age + 'd') + '</td>' +
        '<td class="num">' + r.mult.toFixed(2) + ' <span style="color:var(--dim)">(' + r.mult_n + ')</span></td>' +
        '<td class="num">' + bar + (r.odds * 100).toFixed(0) + '% <span style="color:var(--dim)">(' + r.odds_k + '/' + r.odds_n + ')</span></td>' +
        '<td class="num"><b>' + usd(r.implied) + '</b></td>' +
        '<td class="num">' + usd(r.ev) + '</td>' +
        '<td class="num">$' + r.cost.toFixed(2) + '</td>' +
        '<td><span class="pill ' + r.verdict + '">' + r.verdict + '</span></td>' +
        '<td>' + flags + '</td></tr>';
    }).join('');
  }

  // ---- detail view ----
  function showDetail(slug) {
    var r = null;
    R.rows.forEach(function (x) { if (x.slug === slug) r = x; });
    var d = $('detail');
    if (!r) { d.hidden = true; return; }
    var rationale = r.verdict === 'FARM'
      ? 'FARM: odds ' + (r.odds * 100).toFixed(0) + '% × ' + usd(r.implied) + ' implied = ' + usd(r.ev) + ' expected value against about $' + r.cost.toFixed(2) + ' estimated cost.'
      : r.verdict === 'WAIT'
        ? 'WAIT: odds ' + (r.odds * 100).toFixed(0) + '% × ' + usd(r.implied) + ' implied = ' + usd(r.ev) + ' expected value — worth tracking, not yet worth the cost.'
        : 'SKIP: odds ' + (r.odds * 100).toFixed(0) + '% × ' + usd(r.implied) + ' implied = ' + usd(r.ev) + ' expected value does not clear the verdict thresholds.';
    d.innerHTML = '<button class="back" id="backBtn" type="button">← Back to board</button>' +
      '<h2>#' + r.rank + ' · ' + esc(r.name) + ' <span style="color:var(--mut);font-size:13px">' + esc(r.slug) + '</span> ' +
      '<span class="pill ' + r.verdict + '">' + r.verdict + '</span></h2>' +
      '<p>' + esc(r.category || 'No category') + ' · ' + esc(r.chains.join(', ')) + ' · records no token · ' +
      (r.watch ? 'on the watchlist' : 'early, below the $50M floor') + (r.listed ? ' · listed ' + r.listed : ' · listing date missing') + '</p>' +
      '<div class="kv">' +
      '<div><label>TVL</label><b>' + usd(r.tvl) + '</b><small>snapshot figure</small></div>' +
      '<div><label>Peer multiple</label><b>' + r.mult.toFixed(3) + '</b><small>' + r.mult_n + ' mcap peers in category</small></div>' +
      '<div><label>Momentum × age</label><b>' + r.mom.toFixed(3) + ' × ' + r.agef.toFixed(3) + '</b><small>7d ' + pct(r.chg) + ' · age ' + (r.age === null ? 'unknown' : r.age + 'd') + '</small></div>' +
      '<div><label>Implied value</label><b>' + usd(r.implied) + '</b><small>TVL × multiple × momentum × age (≈, rounding)</small></div>' +
      '<div><label>Token odds</label><b>' + (r.odds * 100).toFixed(1) + '%</b><small>' + r.odds_k + ' of ' + r.odds_n + ' category peers record a token</small></div>' +
      '<div><label>Expected value</label><b>' + usd(r.ev) + '</b><small>odds × implied</small></div>' +
      '<div><label>Estimated farm cost</label><b>$' + r.cost.toFixed(2) + '</b><small>plus $' + r.capital + ' capital, hold ' + r.hold + ' days</small></div>' +
      '<div><label>Integrity flags</label><b>' + (r.flags.length ? r.flags.join(', ') : 'none') + '</b><small>see strip for meanings</small></div>' +
      '</div>' +
      '<p>' + rationale + '</p>' +
      '<h3>Farm plan — ' + r.steps.length + ' steps, costed</h3>' +
      '<ol class="steps">' + r.steps.map(function (s, i) { return '<li><b>Step ' + (i + 1) + '.</b> ' + esc(s) + '</li>'; }).join('') + '</ol>';
    d.hidden = false;
    $('backBtn').addEventListener('click', function () { location.hash = ''; });
    d.scrollIntoView();
  }

  // ---- live tokens ----
  $('liveTable').innerHTML = '<tr><th>Protocol</th><th>Category</th><th>Chains</th><th>TVL</th><th>Market cap</th><th>7d</th></tr>' +
    R.live.map(function (p) {
      return '<tr><td><b>' + esc(p.name) + '</b> <span style="color:var(--dim)">' + esc(p.slug) + (p.symbol ? ' · ' + esc(p.symbol) : '') + '</span></td>' +
        '<td>' + esc(p.category || '—') + '</td><td>' + esc(p.chains.slice(0, 2).join(', ')) + '</td>' +
        '<td>' + usd(p.tvl_usd) + '</td><td>' + (p.mcap_usd === null ? '—' : usd(p.mcap_usd)) + '</td><td>' + pct(p.change_7d) + '</td></tr>';
    }).join('');

  // ---- events + hash routing ----
  document.querySelectorAll('#board thead th[data-k]').forEach(function (th) {
    th.addEventListener('click', function () {
      var k = th.getAttribute('data-k');
      if (sortKey === k) sortDir = -sortDir; else { sortKey = k; sortDir = k === 'name' || k === 'category' || k === 'chains' ? 1 : -1; }
      render();
    });
  });
  $('rows').addEventListener('click', function (e) {
    var tr = e.target.closest('tr[data-slug]');
    if (tr) location.hash = '#/detail/' + tr.getAttribute('data-slug');
  });
  ['q', 'fCat', 'fChain', 'fVerdict', 'fList', 'fOdds'].forEach(function (id) {
    $(id).addEventListener('input', render);
    $(id).addEventListener('change', render);
  });
  $('reset').addEventListener('click', function () {
    $('q').value = ''; $('fCat').value = ''; $('fChain').value = ''; $('fVerdict').value = '';
    $('fList').value = ''; $('fOdds').value = ''; location.hash = ''; render();
  });
  function route() {
    var h = location.hash || '';
    var m = h.match(/^#\/detail\/(.+)$/);
    if (m) { showDetail(decodeURIComponent(m[1])); return; }
    var f = h.match(/^#\/filter\/(\w+)\/(.+)$/);
    if (f) {
      if (f[1] === 'verdict') $('fVerdict').value = decodeURIComponent(f[2]);
      if (f[1] === 'category') $('fCat').value = decodeURIComponent(f[2]);
    }
    $('detail').hidden = true;
    render();
  }
  window.addEventListener('hashchange', route);
  route();
})();
