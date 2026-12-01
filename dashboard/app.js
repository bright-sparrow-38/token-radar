// Token Radar dashboard, third revision. Everything it shows comes from
// window.RADAR in the data.js that main.ts writes beside this folder — the
// page fetches nothing, phones nothing home, and works from the file alone.
// It draws the ranked board with search, a category filter and sortable
// columns, a live-token view set apart from the ranking, and a detail drawer
// per protocol that recomputes the row's implied value from the row itself.
(() => {
  'use strict';

  const DATA = window.RADAR;
  if (!DATA) return;
  const mount = document.getElementById('board');
  const view = { query: '', category: 'all', tab: 'pre-token', sortKey: 'implied', sortDir: -1, open: null };

  // -- formatting ------------------------------------------------------------

  const plainUsd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
  const money = (n) => {
    if (n === null || n === undefined || !Number.isFinite(n)) return 'n/a';
    if (Math.abs(n) >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
    if (Math.abs(n) >= 1e6) return `$${(n / 1e6).toFixed(1)}M`;
    if (Math.abs(n) >= 1e3) return `$${Math.round(n / 1e3)}K`;
    return plainUsd.format(n);
  };
  const percent = (n) => {
    if (n === null || n === undefined || !Number.isFinite(n)) return 'n/a';
    return `${n > 0 ? '+' : ''}${n.toFixed(2)}%`;
  };
  const ageLabel = (days) => {
    if (days === null || days === undefined) return 'unknown';
    if (days >= 365) return `${(days / 365).toFixed(1)}y`;
    return `${Math.max(0, Math.round(days))}d`;
  };

  // -- the model, restated -----------------------------------------------------
  // The same arithmetic lib/model.ts scores with, so the drawer can check the
  // board's number against the row's own figures in front of the reader.

  const recompute = (row, model) => {
    const raw = row.change_7d === null || row.change_7d === undefined ? 0 : row.change_7d;
    const growthPct = Math.min(model.growth_cap, Math.max(model.growth_floor, raw));
    const growth = 1 + (growthPct / 100) * model.growth_weight;
    const age = row.age_days === null || row.age_days === undefined ? model.unknown_age_days : row.age_days;
    const maturity =
      model.maturity_floor +
      (Math.min(Math.max(age, 0), model.maturity_days) / model.maturity_days) * model.maturity_range;
    return Math.max(1, Math.round(row.tvl_usd * row.category_multiple * growth * maturity));
  };

  // -- farm plans, restated ----------------------------------------------------
  // board.json carries each plan as finished strings; the drawer rebuilds the
  // same plan from the row so the two can be compared. The derivation is the
  // model's: category picks the actions, TVL the ticket, age the hold.

  const firstChain = (row) => (row.chains && row.chains.length > 0 ? row.chains[0] : 'its main chain');
  const ticket = (row) => (row.tvl_usd >= 5e9 ? 250 : row.tvl_usd >= 1e9 ? 150 : row.tvl_usd >= 1e8 ? 100 : 50);
  const holdDays = (age) => (age === null || age === undefined ? 30 : age < 180 ? 60 : age < 365 ? 45 : 30);

  const OPENERS = [
    [['lend', 'cdp', 'collateral'], (n, c, $) => `Supply $${$} of USDC to ${n} on ${c} and keep the position open.`],
    [['dex', 'yield', 'leveraged farm'], (n, c, $) => `Provide $${$} of liquidity to ${n}'s main pool on ${c} and keep the position open.`],
    [['bridge'], (n, c, $) => `Bridge $${$} of USDC to ${c} through ${n} and use the bridged funds in its app.`],
    [['staking', 'restak'], (n, c, $) => `Stake $${$} of the chain's staking asset through ${n} and keep the receipt.`],
    [['perpetual', 'derivative'], (n, c, $) => `Deposit $${$} of USDC as margin on ${n} and open one small hedge.`],
    [['prediction'], (n, c, $) => `Fund $${$} and place one market position on ${n}.`],
    [['curator', 'allocator'], (n, c, $) => `Deposit $${$} into a ${n} vault on ${c} and keep the shares.`],
    [['stable'], (n, c, $) => `Mint or deposit $${$} of the stable asset through ${n} on ${c}.`],
    [['rwa'], (n, c, $) => `Mint $${$} of the protocol's yield asset on ${c} and hold it.`],
    [['insurance'], (n, c, $) => `Buy $${$} of cover from ${n} on ${c} and keep the policy.`],
  ];
  const DEEPENERS = [
    [['lend', 'cdp', 'collateral'], (n, c, h) => `Borrow at most $${h} against the supply on ${n}, keeping the health factor above 2.0, and redeposit the borrowed USDC once so both sides of the market record your wallet.`],
    [['dex', 'yield', 'leveraged farm'], (n, c, h) => `Route one swap of about $${h} through ${n}'s main pool on ${c} each week, and rebalance the liquidity position back to its starting range after the swap.`],
    [['bridge'], (n, c, h) => `Bridge a second, smaller transfer of about $${h} back across ${n} a week later, then make one transaction with the returned funds on ${c} so both directions count.`],
    [['staking', 'restak'], (n) => `Claim the first staking reward on ${n} when it appears, then restake half of it and leave the rest in the wallet as a visible, dated reward record.`],
    [['perpetual', 'derivative'], (n) => `Keep the margin ratio on ${n} above 3.0 at all times, and close and reopen the small hedge once a week instead of leaving one untouched position.`],
    [['curator', 'allocator'], (n, c, h) => `Split the deposit on ${n}: keep the first vault share, and move about $${h} into a second vault on ${c} so the wallet shows allocation activity, not one static deposit.`],
  ];
  const pickRule = (table, category) => {
    const c = (category || '').toLowerCase();
    for (const [keys, fn] of table) if (keys.some((k) => c.includes(k))) return fn;
    return null;
  };
  const flattenStep = (step) => {
    let s = `${step.text} Cost: ${step.cost}. Time: ${step.time}.`;
    if (s.length > 600) s = `${s.slice(0, 596)}...`;
    if (s.length < 20) s += " Hold the position and check the protocol's own page.";
    return s;
  };
  const farmPlan = (row) => {
    const chain = firstChain(row);
    const capital = ticket(row);
    const hold = holdDays(row.age_days);
    const open = pickRule(OPENERS, row.category) ??
      ((n, c, $) => `Deposit $${$} of USDC into ${n} on ${c} and keep the position open.`);
    const half = Math.max(25, Math.round(capital / 2));
    const deepen = pickRule(DEEPENERS, row.category) ??
      ((n, c, h) => `Use a second core feature of ${n} on ${c} with about $${h} a week after the first deposit, so the wallet's history shows two different kinds of real activity.`);
    return [
      { text: 'Use a fresh wallet that holds only the funds you plan to farm, and keep its seed phrase offline.', cost: 'under $3 of gas for the first transaction', time: '5 minutes' },
      { text: open(row.name, chain, capital), cost: `$${capital} of capital and about $${capital >= 150 ? 8 : 4} of gas`, time: '15 minutes to set up' },
      { text: deepen(row.name, chain, half), cost: 'about $3 of gas', time: '15 minutes, one week after the first deposit' },
      { text: `Make one qualifying action on ${row.name} each week, such as a deposit, a borrow, a swap or a vote, and vary the day and the amount slightly so the history reads as real use.`, cost: 'about $2 of gas a week', time: '10 minutes a week' },
      { text: `Hold the position for at least ${hold} days so the activity is counted in more than one snapshot.`, cost: `the $${capital} stays in the position`, time: `${hold} days` },
      { text: "Before you withdraw, open the protocol's own points or rewards page and claim only from the link it publishes.", cost: 'no fee to check, and never pay to claim', time: '10 minutes' },
      { text: 'Write the wallet, the dates and every transaction in a farm log so you can repeat the position or unwind it.', cost: 'nothing but the log', time: '5 minutes' },
    ].map(flattenStep);
  };

  // -- a tiny element builder ---------------------------------------------------

  function h(tag, attrs, ...children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [key, value] of Object.entries(attrs)) {
        if (value === null || value === undefined) continue;
        if (key === 'class') node.className = value;
        else if (key === 'text') node.textContent = value;
        else if (key === 'html') node.innerHTML = value;
        else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
        else node.setAttribute(key, value);
      }
    }
    const append = (child) => {
      if (child === null || child === undefined) return;
      if (Array.isArray(child)) child.forEach(append);
      else node.append(typeof child === 'string' ? document.createTextNode(child) : child);
    };
    children.forEach(append);
    return node;
  }

  // -- hash state: #q=, #category=, #p= ----------------------------------------

  const readHash = () => {
    const raw = window.location.hash.replace(/^#/, '');
    if (!raw) return;
    const params = new URLSearchParams(raw);
    if (params.get('q')) view.query = params.get('q');
    if (params.get('p')) view.open = params.get('p');
    if (params.get('category')) view.category = params.get('category');
  };
  const writeHash = () => {
    const params = new URLSearchParams();
    if (view.query) params.set('q', view.query);
    if (view.category !== 'all') params.set('category', view.category);
    if (view.open) params.set('p', view.open);
    const text = params.toString();
    window.history.replaceState(null, '', text ? `#${text}` : window.location.pathname + window.location.search);
  };

  // -- row selection and ordering ------------------------------------------------

  const visibleRows = () => {
    const q = view.query.trim().toLowerCase();
    return DATA.rows.filter((r) => {
      if (view.category !== 'all' && r.category !== view.category) return false;
      if (!q) return true;
      return [r.name, r.slug, r.category, (r.chains || []).join(' ')].join(' ').toLowerCase().includes(q);
    });
  };
  const sortValue = (r, key) => {
    if (key === 'name') return r.name.toLowerCase();
    if (key === 'tvl') return r.tvl_usd;
    if (key === 'growth') return r.change_7d === null ? -Infinity : r.change_7d;
    if (key === 'age') return r.age_days === null ? Infinity : r.age_days;
    return r.implied_value_usd;
  };
  const orderedRows = (list) =>
    list.slice().sort((a, b) => {
      const av = sortValue(a, view.sortKey);
      const bv = sortValue(b, view.sortKey);
      if (av < bv) return -view.sortDir;
      if (av > bv) return view.sortDir;
      return a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0;
    });

  // -- page sections ---------------------------------------------------------------

  const headerBar = () =>
    h('header', { class: 'top' },
      h('div', { class: 'brand' }, h('span', { class: 'mark' }), h('span', { class: 'brand-name', text: 'Token Radar' })),
      h('div', { class: 'top-meta' },
        h('span', { text: `Snapshot ${DATA.as_of}` }),
        h('span', { text: 'DefiLlama protocol index' }),
        h('span', { text: `${DATA.model_version} model` })));

  const ledeBlock = () =>
    h('section', { class: 'lede' },
      h('div', null,
        h('h1', { text: `${DATA.watchlist_size} watchlist protocols, ranked by implied value` }),
        h('p', { text: `The watchlist is the floor: every protocol with at least $${Math.round(DATA.floor_usd / 1e6)}M of TVL and no token on record. The early radar adds ${DATA.early_size} pre-token protocols below that floor. Each one is valued at the multiple its own category's tokenized peers actually trade at, not one flat multiple for all of DeFi. Implied value is a model, not a promise.` })),
      h('div', { class: 'facts' },
        h('div', { class: 'fact' }, h('span', { text: 'Watchlist covered' }), h('b', { text: `${DATA.watchlist_size} / ${DATA.watchlist_size}` })),
        h('div', { class: 'fact' }, h('span', { text: 'Pre-token rows scored' }), h('b', { text: String(DATA.board_size) })),
        h('div', { class: 'fact' }, h('span', { text: 'Early rows below the floor' }), h('b', { text: String(DATA.early_size) })),
        h('div', { class: 'fact' }, h('span', { text: 'Live-token protocols set aside' }), h('b', { text: String(DATA.live_size) }))));

  const controlsBar = () => {
    const categories = [...new Set(DATA.rows.map((r) => r.category || 'Other'))].sort();
    const search = h('input', { type: 'search', id: 'q', placeholder: 'Search name, category or chain', value: view.query, 'aria-label': 'Search the board' });
    search.addEventListener('input', () => { view.query = search.value; writeHash(); render(); });
    const select = h('select', { id: 'category', 'aria-label': 'Filter by category' },
      h('option', { value: 'all', text: 'All categories' }),
      categories.map((c) => h('option', { value: c, text: c, selected: c === view.category ? 'selected' : null })));
    select.addEventListener('change', () => { view.category = select.value; writeHash(); render(); });
    const preBtn = h('button', { type: 'button', 'aria-pressed': view.tab === 'pre-token' ? 'true' : 'false', text: 'Pre-token', onclick: () => { view.tab = 'pre-token'; render(); } });
    const liveBtn = h('button', { type: 'button', 'aria-pressed': view.tab === 'live' ? 'true' : 'false', text: 'Live token', onclick: () => { view.tab = 'live'; render(); } });
    return h('div', { class: 'controls' },
      h('div', { class: 'field' }, h('label', { for: 'q', text: 'Search' }), search),
      h('div', { class: 'field' }, h('label', { for: 'category', text: 'Category' }), select),
      h('div', { class: 'field' }, h('span', { class: 'sub', text: 'Token status' }), h('div', { class: 'tabs' }, preBtn, liveBtn)),
      h('span', { class: 'count', text: view.tab === 'pre-token' ? `${visibleRows().length} rows shown` : `${DATA.live.length} live-token protocols` }));
  };

  const sortableHead = (key, label) =>
    h('th', { scope: 'col' },
      h('button', {
        type: 'button',
        onclick: () => {
          if (view.sortKey === key) view.sortDir = -view.sortDir;
          else { view.sortKey = key; view.sortDir = -1; }
          render();
        },
      }, label, view.sortKey === key ? h('span', { 'aria-hidden': 'true', text: view.sortDir < 0 ? ' v' : ' ^' }) : null));

  const chainSummary = (r) => (r.chains && r.chains.length ? r.chains.slice(0, 2).join(', ') : 'an unnamed chain');

  const boardPanel = () => {
    const list = orderedRows(visibleRows());
    if (list.length === 0) {
      return h('div', { class: 'panel' }, h('div', { class: 'empty' },
        h('h2', { text: 'No protocol matches that filter' }),
        h('p', { text: 'Clear the search or pick another category to see the board again.' }),
        h('button', { class: 'button primary', type: 'button', text: 'Clear filters', onclick: () => { view.query = ''; view.category = 'all'; writeHash(); render(); } })));
    }
    const peak = list[0].implied_value_usd || 1;
    const body = h('tbody');
    for (const r of list) {
      const growthClass = r.change_7d === null ? '' : r.change_7d >= 0 ? 'pos' : 'neg';
      body.appendChild(h('tr', {
        'data-selected': view.open === r.slug ? 'true' : 'false',
        tabindex: '0',
        onclick: () => openDetail(r.slug),
        onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openDetail(r.slug); } },
      },
        h('td', { class: 'num', text: String(r.rank) }),
        h('td', null, h('div', { class: 'name' },
          h('b', { text: r.name }),
          h('span', { class: 'sub', text: `${r.category || 'Other'} on ${chainSummary(r)}` }))),
        h('td', { class: 'num', text: money(r.tvl_usd) }),
        h('td', { class: `num ${growthClass}`, text: r.change_7d === null ? 'n/a' : percent(r.change_7d) }),
        h('td', { class: 'num', text: ageLabel(r.age_days) }),
        h('td', null, h('div', { class: 'implied' },
          h('div', { class: 'bar', 'aria-hidden': 'true' }, h('i', { style: `width:${Math.max(3, Math.round((r.implied_value_usd / peak) * 100))}%` })),
          h('span', { class: 'num', text: money(r.implied_value_usd) }))),
        h('td', null, h('span', { class: 'status', text: 'no token' }))));
    }
    return h('div', { class: 'panel' },
      h('div', { class: 'table-wrap' },
        h('table', null,
          h('caption', { class: 'sub', text: 'Pre-token protocols, strongest implied value first. Select a row for its model and farm plan.' }),
          h('thead', null, h('tr', null,
            sortableHead('implied', 'Rank'),
            sortableHead('name', 'Protocol'),
            sortableHead('tvl', 'TVL'),
            sortableHead('growth', '7d'),
            sortableHead('age', 'Age'),
            sortableHead('implied', 'Implied value'),
            h('th', { scope: 'col', text: 'Token' }))),
          body)));
  };

  const livePanel = () => {
    const body = h('tbody');
    for (const r of DATA.live) {
      body.appendChild(h('tr', null,
        h('td', { class: 'num', text: 'live' }),
        h('td', null, h('div', { class: 'name' }, h('b', { text: r.name }), h('span', { class: 'sub', text: `${r.category || 'Other'} on ${chainSummary(r)}` }))),
        h('td', { class: 'num', text: money(r.tvl_usd) }),
        h('td', { class: `num ${r.change_7d !== null && r.change_7d >= 0 ? 'pos' : 'neg'}`, text: percent(r.change_7d) }),
        h('td', { class: 'num', text: money(r.mcap_usd) }),
        h('td', null, h('span', { class: 'status', text: 'already trades' }))));
    }
    return h('div', { class: 'panel' },
      h('div', { class: 'table-wrap' },
        h('table', null,
          h('caption', { class: 'sub', text: 'Token live: these protocols already trade, so their market cap is a fact, not a model. They are set aside from the pre-token ranking.' }),
          h('thead', null, h('tr', null,
            h('th', { scope: 'col', text: 'Status' }),
            h('th', { scope: 'col', text: 'Protocol' }),
            h('th', { scope: 'col', text: 'TVL' }),
            h('th', { scope: 'col', text: '7d' }),
            h('th', { scope: 'col', text: 'Market cap' }),
            h('th', { scope: 'col', text: 'Token' }))),
          body)));
  };

  const modelPanel = () => {
    const m = DATA.model;
    return h('section', { class: 'panel model' },
      h('h2', { text: 'How implied value is computed' }),
      h('p', { class: 'sub', text: 'Every row is scored by one function of the snapshot figures. No protocol name is special-cased, and no row is hand-picked.' }),
      h('div', { class: 'formula' },
        `implied = round( tvl_usd x category_multiple x (1 + clamp(change_7d, ${m.growth_floor}, ${m.growth_cap}) / 100 x ${m.growth_weight}) x (${m.maturity_floor} + min(age_days, ${m.maturity_days}) / ${m.maturity_days} x ${m.maturity_range}) )`),
      h('p', { class: 'sub', text: `category_multiple is read off the snapshot itself, not assumed: for each category, take the median market-cap/TVL of the protocols in it that already trade a token, blend it geometrically with the global median (${DATA.global_median}), and clamp to [0.05, 2.5]. A category with fewer than four tokenized peers falls back to the global median. A lending market and an RWA issuer do not trade at the same multiple, and the board no longer pretends they do. TVL and seven-day growth come from the snapshot. Age is the time since the protocol was first listed; an unlisted age uses ${m.unknown_age_days} days.` }));
  };

  // -- detail drawer ---------------------------------------------------------------

  const dialog = h('dialog', { class: 'detail', id: 'detail', 'aria-labelledby': 'detail-title' });
  dialog.addEventListener('close', () => { view.open = null; writeHash(); });

  const equationRow = (label, value) => h('div', null, h('span', { text: label }), h('b', { class: 'num', text: value }));

  function openDetail(slug) {
    const row = DATA.rows.find((r) => r.slug === slug);
    if (!row) return;
    view.open = slug;
    writeHash();
    dialog.textContent = '';
    const check = recompute(row, DATA.model);
    dialog.appendChild(h('div', { class: 'detail-head' },
      h('div', null,
        h('span', { class: 'brand-name', text: `Rank ${row.rank} of ${DATA.board_size}` }),
        h('h2', { id: 'detail-title', text: row.name }),
        h('p', { class: 'sub', text: `${row.category || 'Other'} on ${row.chains && row.chains.length ? row.chains.join(', ') : 'an unnamed chain'}` })),
      h('button', { class: 'close', type: 'button', 'aria-label': 'Close details', text: 'Close', onclick: () => dialog.close() })));
    dialog.appendChild(h('section', { class: 'detail-section' },
      h('h3', { text: 'Implied value' }),
      h('div', { class: 'equation' },
        equationRow('TVL', money(row.tvl_usd)),
        equationRow('Seven-day growth', percent(row.change_7d)),
        equationRow('Category peer multiple', `${row.category_multiple}x`),
        equationRow('Tokenized peers behind it', row.peer_count > 0 ? `${row.peer_count} peers, median ${row.peer_median}x` : 'global median (too few peers)'),
        equationRow('Age with no token', ageLabel(row.age_days)),
        equationRow('Growth multiplier', String(row.growth_multiplier)),
        equationRow('Maturity multiplier', String(row.maturity_multiplier)),
        equationRow('Implied value', money(row.implied_value_usd))),
      h('p', { class: 'sub', text: `Model ${DATA.model_version}: the same function scores every protocol. The page recomputes this row as ${money(check)}${check === row.implied_value_usd ? ', the same number board.json carries.' : ', which differs from the board: the data would be stale.'} This is an estimate, not a price.` })));
    dialog.appendChild(h('section', { class: 'detail-section' },
      h('h3', { text: 'Farm plan' }),
      h('ol', { class: 'steps' }, farmPlan(row).map((s) => {
        const at = s.indexOf(' Cost: ');
        const action = at >= 0 ? s.slice(0, at) : s;
        const tail = at >= 0 ? s.slice(at + 1) : '';
        return h('li', null, h('b', { text: action }), h('span', { class: 'cost', text: tail }));
      }))));
    if (typeof dialog.showModal === 'function') {
      if (!dialog.open) dialog.showModal();
    } else {
      dialog.setAttribute('open', '');
    }
  }

  // -- render -----------------------------------------------------------------------

  function render() {
    mount.textContent = '';
    const shell = h('div', { class: 'shell' });
    shell.appendChild(headerBar());
    shell.appendChild(ledeBlock());
    shell.appendChild(controlsBar());
    shell.appendChild(view.tab === 'pre-token' ? boardPanel() : livePanel());
    if (view.tab === 'pre-token') shell.appendChild(modelPanel());
    mount.appendChild(shell);
    mount.setAttribute('aria-busy', 'false');
    if (!dialog.isConnected) mount.appendChild(dialog);
    if (view.open) openDetail(view.open);
  }

  readHash();
  render();
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && dialog.open) dialog.close();
  });
})();
