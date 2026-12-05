/*
 * FLOWTRACK core engine (no DOM). Ingestion pipeline, ledger maths,
 * duplicate detection, transfer matching, learning rules, reports and the
 * deterministic financial assistant.
 *
 * Storage is abstracted: `store` must expose
 *   get(id) -> body|undefined, list(prefix) -> [body], put(id, body), del(id)
 * Document id prefixes:
 *   tx_  transactions          raw_ original messages (kept separately)
 *   ac_  accounts              ct_  contacts (senders / recipients / merchants)
 *   rl_  recognition rules     tr_  internal transfers
 *   meta_settings, meta_categories, meta_notifs, meta_audit
 */
(function (root) {
  'use strict';
  var P = root.FTParser || (typeof require !== 'undefined' ? require('./parser.js') : null);

  var DEFAULT_CATEGORIES = {
    income: ['Salary', 'Business income', 'Sales', 'Freelance income', 'Investment income', 'Gifts', 'Refunds', 'Other income'],
    expense: ['Food', 'Transportation', 'Fuel', 'Housing', 'Utilities', 'Education', 'Healthcare', 'Shopping', 'Entertainment', 'Travel', 'Subscriptions', 'Business expenses', 'Rent', 'Staff payments', 'Equipment', 'Bank charges', 'Taxes', 'Other expenses']
  };
  var DEFAULT_SETTINGS = {
    autoSave: true, autoSaveThreshold: 0.8, retentionDays: 0,
    senders: [{ provider: 'telebirr', sender: '127' }, { provider: 'cbe', sender: 'CBE' }],
    notify: { received: true, sent: true, recorded: true, review: true, duplicate: true, transfer: true, unusual: true, refund: true, recurring: true, failure: true, report: true },
    theme: 'auto', baseCurrency: 'ETB'
  };

  function r2(n) { return Math.round(n * 100) / 100; }
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function ymd(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function hms(d) { return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()); }
  function slug(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); }
  function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function dtOf(tx) { return new Date((tx.date || '1970-01-01') + 'T' + (tx.time || '00:00:00')).getTime(); }
  function sortKey(tx) { return (tx.date || '0000') + 'T' + (tx.time || '00:00:00') + '|' + (tx.createdAt || ''); }

  function Core(store, opts) {
    this.s = store;
    opts = opts || {};
    this.now = opts.now || function () { return new Date(); };
    this.onNotify = opts.onNotify || function () {};
  }
  var C = Core.prototype;

  /* ---------------------------------------------------------------- basics */
  C.settings = function () { var s = this.s.get('meta_settings'); return Object.assign(clone(DEFAULT_SETTINGS), s || {}); };
  C.saveSettings = function (patch) { var s = Object.assign(this.settings(), patch); this.s.put('meta_settings', s); return s; };
  C.categories = function () { return this.s.get('meta_categories') || clone(DEFAULT_CATEGORIES); };
  C.saveCategories = function (c) { this.s.put('meta_categories', c); };
  C.txs = function () { return this.s.list('tx_'); };
  C.tx = function (id) { return this.s.get(id); };
  C.accounts = function () { return this.s.list('ac_').sort(function (a, b) { return (a.createdAt || '').localeCompare(b.createdAt || ''); }); };
  C.account = function (id) { return this.s.get(id); };
  C.contacts = function () { return this.s.list('ct_'); };
  C.contact = function (key) { return key ? this.s.get('ct_' + P.hash(key)) : null; };
  C.rules = function () { return this.s.list('rl_'); };
  C.raws = function () { return this.s.list('raw_'); };
  C.notifs = function () { return (this.s.get('meta_notifs') || { items: [] }).items; };

  C.audit = function (action, detail) {
    var a = this.s.get('meta_audit') || { items: [] };
    a.items.unshift({ at: this.now().toISOString(), action: action, detail: detail });
    a.items = a.items.slice(0, 500);
    this.s.put('meta_audit', a);
  };
  C.notify = function (type, text, txId) {
    var pref = this.settings().notify;
    if (pref && pref[type] === false) return;
    var n = this.s.get('meta_notifs') || { items: [] };
    var item = { id: uid(), type: type, text: text, txId: txId || null, at: this.now().toISOString(), read: false };
    n.items.unshift(item);
    n.items = n.items.slice(0, 200);
    this.s.put('meta_notifs', n);
    this.onNotify(item);
  };
  C.markNotifsRead = function () {
    var n = this.s.get('meta_notifs') || { items: [] };
    n.items.forEach(function (i) { i.read = true; });
    this.s.put('meta_notifs', n);
  };

  /* --------------------------------------------------------------- ledger */
  /* Signed change to the account balance. null when the message gives no amount. */
  C.movement = function (tx) {
    if (tx.type === 'adjustment') return tx.amount;
    var t = tx.total != null ? tx.total : tx.amount != null ? r2(tx.amount + (tx.direction === 'out' ? (tx.chargesTotal || 0) : 0)) : null;
    if (t == null) return null;
    return tx.direction === 'in' ? t : -t;
  };
  C.isIncome = function (tx) { return tx.direction === 'in' && tx.type !== 'transfer' && tx.type !== 'adjustment'; };
  C.isExpense = function (tx) { return tx.direction === 'out' && tx.type !== 'transfer' && tx.type !== 'adjustment'; };

  /* Totals per currency. Charges are always expenses (also on transfers);
   * transfer principals never count as income or expense. */
  C.summarize = function (txs) {
    var by = {};
    var self = this;
    txs.forEach(function (tx) {
      var c = tx.currency || 'ETB';
      var s = by[c] || (by[c] = { income: 0, expensePrincipal: 0, charges: 0, expenses: 0, transfersIn: 0, transfersOut: 0, net: 0, cashIn: 0, cashOut: 0, unresolved: 0, unresolvedCount: 0, countIn: 0, countOut: 0 });
      if (tx.direction === 'in') s.countIn++; else if (tx.direction === 'out') s.countOut++;
      if (tx.amount == null && tx.type !== 'adjustment') { s.unresolvedCount++; if (tx.total != null) s.unresolved += tx.total - (tx.chargesTotal || 0); }
      if (self.isIncome(tx) && tx.amount != null) s.income += tx.amount;
      if (self.isExpense(tx) && tx.amount != null) s.expensePrincipal += tx.amount;
      if (tx.type === 'transfer' && tx.amount != null) { if (tx.direction === 'in') s.transfersIn += tx.amount; else s.transfersOut += tx.amount; }
      s.charges += tx.chargesTotal || 0;
      var m = self.movement(tx);
      if (m != null && tx.type !== 'adjustment') { if (m > 0) s.cashIn += m; else s.cashOut -= m; }
    });
    Object.keys(by).forEach(function (c) {
      var s = by[c];
      Object.keys(s).forEach(function (k) { if (typeof s[k] === 'number' && !/count/i.test(k)) s[k] = r2(s[k]); });
      s.expenses = r2(s.expensePrincipal + s.charges);
      s.net = r2(s.income - s.expenses);
    });
    return by;
  };

  C.groupBy = function (txs, keyFn, valFn) {
    var m = {};
    txs.forEach(function (t) { var k = keyFn(t); if (k == null) return; var v = valFn(t); if (v == null) return; m[k] = r2((m[k] || 0) + v); });
    return Object.keys(m).map(function (k) { return { key: k, value: m[k] }; }).sort(function (a, b) { return b.value - a.value; });
  };
  C.expenseByCategory = function (txs) {
    var self = this, rows = this.groupBy(txs.filter(function (t) { return self.isExpense(t); }), function (t) { return t.category || 'Uncategorised'; }, function (t) { return t.amount; });
    var charges = r2(txs.reduce(function (s, t) { return s + (t.chargesTotal || 0); }, 0));
    if (charges) {
      var bc = rows.filter(function (r) { return r.key === 'Bank charges'; })[0];
      if (bc) bc.value = r2(bc.value + charges); else rows.push({ key: 'Bank charges', value: charges });
      rows.sort(function (a, b) { return b.value - a.value; });
    }
    return rows;
  };
  C.incomeByCategory = function (txs) {
    var self = this;
    return this.groupBy(txs.filter(function (t) { return self.isIncome(t); }), function (t) { return t.category || 'Uncategorised'; }, function (t) { return t.amount; });
  };

  C.accountTxs = function (acId) {
    return this.txs().filter(function (t) { return t.accountId === acId; }).sort(function (a, b) { return sortKey(a).localeCompare(sortKey(b)); });
  };
  /* Reported balance = latest balance stated by the bank. Calculated balance =
   * opening + every recorded movement since. The difference is shown, never hidden. */
  C.accountBalance = function (ac) {
    var txs = this.accountTxs(ac.id), self = this;
    var withBal = txs.filter(function (t) { return t.balanceAfter != null; });
    var last = withBal[withBal.length - 1];
    var calc = null;
    if (ac.openingBalance != null) {
      calc = ac.openingBalance;
      txs.forEach(function (t) {
        if (ac.openingDate && t.date && t.date < ac.openingDate) return;
        var m = self.movement(t);
        if (m != null) calc += m;
      });
      calc = r2(calc);
    }
    var reported = last ? last.balanceAfter : null;
    return { reported: reported, reportedAt: last ? (last.date + ' ' + (last.time || '')) : null, calculated: calc, diff: reported != null && calc != null ? r2(reported - calc) : null, lastTx: txs[txs.length - 1] || null };
  };
  /* Consecutive bank-stated balances must agree with the movement between them.
   * A break usually means a message was missed (or arrived out of order). */
  C.balanceChain = function (acId) {
    var txs = this.accountTxs(acId).filter(function (t) { return t.balanceAfter != null; }), gaps = [], self = this;
    for (var i = 1; i < txs.length; i++) {
      var m = self.movement(txs[i]);
      if (m == null) continue;
      var expected = r2(txs[i - 1].balanceAfter + m);
      if (Math.abs(expected - txs[i].balanceAfter) > 0.011) gaps.push({ before: txs[i - 1].id, after: txs[i].id, expected: expected, actual: txs[i].balanceAfter, gap: r2(txs[i].balanceAfter - expected) });
    }
    return gaps;
  };

  /* -------------------------------------------------------------- accounts */
  C.findOrCreateAccount = function (p) {
    var all = this.accounts().filter(function (a) { return a.status !== 'deleted'; });
    var accts = all.filter(function (a) { return a.provider === p.provider; });
    var num = p.account.number && /\d{4}/.test(p.account.number.replace(/\D/g, '')) ? p.account.number : null;
    var last4 = p.account.last4;
    var hit = null;
    if (last4) hit = accts.filter(function (a) { return a.last4 === last4; })[0];
    if (!hit && last4) {
      // An account the user added by hand with the same last 4 digits is the same
      // account: adopt it for this provider instead of creating a duplicate.
      hit = all.filter(function (a) { return a.last4 === last4 && (a.provider === 'manual' || !a.provider); })[0] || null;
      if (hit) { hit.provider = p.provider; if (!hit.institution) hit.institution = p.providerName; this.s.put(hit.id, hit); this.audit('account.linked', hit.name + ' now receives ' + p.providerName + ' messages'); }
    }
    if (!hit && last4) {
      // An account first seen without a number gets its number now.
      var unnumbered = accts.filter(function (a) { return !a.last4; });
      if (unnumbered.length === 1) { hit = unnumbered[0]; hit.last4 = last4; hit.number = num; this.s.put(hit.id, hit); }
    }
    if (!hit && !last4 && accts.length) hit = accts[accts.length - 1];
    if (hit) {
      if (!hit.holder && p.account.holder) { hit.holder = p.account.holder; this.s.put(hit.id, hit); }
      return { account: hit, created: false };
    }
    var id = 'ac_' + P.hash(p.provider + ':' + (last4 || 'default') + ':' + uid());
    var ac = {
      id: id, name: p.providerName + (last4 ? ' •' + last4 : ''), provider: p.provider, institution: p.providerName,
      type: p.provider === 'telebirr' || /birr|pesa|cash/i.test(p.providerName) ? 'wallet' : 'bank',
      number: num, last4: last4 || null, holder: p.account.holder || null, currency: p.currency || 'ETB',
      openingBalance: null, openingDate: null, openingSource: null, owned: null, status: 'active',
      collection: 'sms', createdAt: this.now().toISOString(), lastSync: null, reconciliations: []
    };
    this.s.put(id, ac);
    this.audit('account.created', ac.name);
    return { account: ac, created: true };
  };
  C.updateAccount = function (id, patch) {
    var a = this.s.get(id); if (!a) return;
    Object.assign(a, patch); this.s.put(id, a);
    this.audit('account.updated', a.name + ': ' + Object.keys(patch).join(', '));
    return a;
  };
  /* Account number: stored as given, shown masked; last 4 digits drive SMS matching. */
  C.setAccountNumber = function (id, number) {
    var a = this.s.get(id); if (!a) return null;
    var digits = String(number || '').replace(/[^0-9]/g, '');
    a.number = number ? String(number).trim() : null;
    a.last4 = digits.length >= 4 ? digits.slice(-4) : null;
    this.s.put(id, a);
    this.audit('account.number', a.name + ': ending ' + (a.last4 || 'none'));
    return a;
  };
  /* Moves one transaction to another account (audit-logged on the transaction). */
  C.moveTx = function (txId, accountId) {
    var tx = this.s.get(txId), to = this.s.get(accountId);
    if (!tx || !to || tx.accountId === accountId) return null;
    var from = this.s.get(tx.accountId);
    this._change(tx, 'accountId', accountId);
    if (tx.currency !== to.currency && tx.method === 'manual') tx.currency = to.currency;
    this.s.put(txId, tx);
    if (tx.transferId) {
      var tr = this.s.get(tx.transferId);
      if (tr) { if (tr.outTx === txId) tr.fromAccount = accountId; if (tr.inTx === txId) tr.toAccount = accountId; this.s.put(tr.id, tr); }
    }
    this.audit('tx.moved', txId + ': ' + (from ? from.name : '?') + ' → ' + to.name);
    return tx;
  };
  /* Deletes an account. Its transactions must go somewhere: moved to another
   * account (moveTo) or, only if the user explicitly asks, deleted with it. */
  C.deleteAccount = function (id, moveTo, deleteTxs) {
    var a = this.s.get(id); if (!a) return { ok: false, reason: 'not_found' };
    var txs = this.accountTxs(id), self = this;
    if (txs.length && !moveTo && !deleteTxs) return { ok: false, reason: 'has_transactions', count: txs.length };
    if (moveTo === id) return { ok: false, reason: 'same_account' };
    if (moveTo && !this.s.get(moveTo)) return { ok: false, reason: 'target_missing' };
    txs.forEach(function (t) { if (moveTo) self.moveTx(t.id, moveTo); else self.deleteTx(t.id); });
    this.s.del(id);
    this.audit('account.deleted', a.name + (txs.length ? (moveTo ? ' — ' + txs.length + ' transaction(s) moved' : ' — ' + txs.length + ' transaction(s) deleted') : ''));
    return { ok: true, moved: moveTo ? txs.length : 0, deleted: moveTo ? 0 : txs.length };
  };
  C.addAccount = function (f) {
    var id = 'ac_' + uid();
    var ac = { id: id, name: f.name, provider: f.provider || 'manual', institution: f.institution || '', type: f.type || 'cash', number: f.number || null, last4: f.number ? String(f.number).replace(/\D/g, '').slice(-4) || null : null, holder: null, currency: f.currency || 'ETB', openingBalance: f.openingBalance == null || f.openingBalance === '' ? null : +f.openingBalance, openingDate: f.openingDate || ymd(this.now()), openingSource: 'entered', owned: true, status: 'active', collection: 'manual', createdAt: this.now().toISOString(), lastSync: null, reconciliations: [] };
    this.s.put(id, ac); this.audit('account.created', ac.name); return ac;
  };
  C.reconcile = function (acId, actual, createAdjustment) {
    var a = this.s.get(acId), b = this.accountBalance(a);
    var ref = b.calculated != null ? b.calculated : b.reported;
    var diff = ref == null ? null : r2(actual - ref);
    a.reconciliations = (a.reconciliations || []).concat([{ at: this.now().toISOString(), actual: actual, calculated: b.calculated, reported: b.reported, diff: diff }]);
    this.s.put(acId, a);
    if (createAdjustment && diff) {
      this.addManual({ accountId: acId, direction: diff > 0 ? 'in' : 'out', amount: Math.abs(diff), type: 'adjustment', description: 'Reconciliation adjustment', category: null, date: ymd(this.now()), balanceAfter: actual });
    }
    this.audit('account.reconciled', a.name + ' actual ' + actual + ' diff ' + diff);
    return diff;
  };

  /* -------------------------------------------------------------- contacts */
  C.contactKeyFor = function (p) {
    var cp = p.counterparty || {};
    if (cp.kind === 'institution') return 'i:' + ((p.intermediary && p.intermediary.id) || slug(cp.name));
    if (cp.id) return p.provider + ':m:' + cp.id;
    if (cp.phone && cp.phone.replace(/\D/g, '').length >= 6 && cp.phone.indexOf('*') < 0) return 'p:' + cp.phone.replace(/\D/g, '');
    if (cp.name) return 'n:' + slug(cp.name) + (cp.phone ? ':' + cp.phone : '');
    return null;
  };
  C.touchContact = function (key, p) {
    if (!key) return null;
    var id = 'ct_' + P.hash(key), c = this.s.get(id);
    if (!c) {
      c = { id: id, key: key, name: p.counterparty.name || p.counterparty.id, displayName: null, kind: p.counterparty.kind, ids: {}, labels: [], notes: '', createdAt: this.now().toISOString() };
      if (p.counterparty.id) c.ids.merchantId = p.counterparty.id;
      if (p.counterparty.phone) c.ids.phone = p.counterparty.phone;
      this.s.put(id, c);
    }
    return c;
  };
  C.updateContact = function (key, patch) {
    var id = 'ct_' + P.hash(key), c = this.s.get(id); if (!c) return;
    Object.assign(c, patch); this.s.put(id, c); this.audit('contact.updated', (c.displayName || c.name)); return c;
  };
  C.contactName = function (tx) {
    var c = this.contact(tx.contactKey);
    if (tx.transferId) {
      var other = this.s.get(tx.transferPeer);
      var oa = other && this.s.get(other.accountId);
      if (oa) return (tx.direction === 'in' ? 'From ' : 'To ') + oa.name + ' (own account)';
    }
    if (c && c.displayName) return c.displayName;
    if (c && c.kind !== 'institution') return c.name || tx.counterpartyName || '—';
    if (tx.originalSenderKnown === false && tx.direction === 'in') return 'Unknown sender via ' + (tx.intermediary ? tx.intermediary.name : 'institution');
    return (c && c.name) || tx.counterpartyName || '—';
  };
  C.contactStats = function () {
    var self = this, map = {};
    this.txs().forEach(function (t) {
      if (!t.contactKey || t.type === 'transfer') return;
      var s = map[t.contactKey] || (map[t.contactKey] = { key: t.contactKey, received: 0, paid: 0, count: 0, last: null });
      s.count++;
      if (t.amount != null) { if (t.direction === 'in') s.received = r2(s.received + t.amount); else s.paid = r2(s.paid + t.amount); }
      if (!s.last || (t.date || '') > s.last) s.last = t.date;
    });
    return this.contacts().map(function (c) { return Object.assign({ contact: c }, map[c.key] || { key: c.key, received: 0, paid: 0, count: 0, last: null }); })
      .sort(function (a, b) { return (b.received + b.paid) - (a.received + a.paid); });
  };

  /* ------------------------------------------------------- categorisation */
  C.ruleFor = function (contactKey) { return contactKey ? this.s.get('rl_' + P.hash(contactKey)) : null; };
  C.suggestCategory = function (p, contactKey) {
    var rule = this.ruleFor(contactKey);
    if (rule && rule.category) return { category: rule.category, source: 'rule' };
    if (p.categoryHint) {
      var cats = this.categories(), list = p.direction === 'in' ? cats.income : cats.expense;
      if (list.indexOf(p.categoryHint) >= 0) return { category: p.categoryHint, source: 'keyword' };
    }
    return { category: null, source: null };
  };
  /* Changes a category and (by default) remembers it for this contact,
   * applying it to that contact's other uncategorised transactions. */
  C.setCategory = function (txId, category, remember) {
    var tx = this.s.get(txId); if (!tx) return 0;
    this._change(tx, 'category', category);
    tx.categorySource = 'user';
    this.s.put(txId, tx);
    var applied = 0, self = this;
    if (remember !== false && tx.contactKey && tx.type !== 'transfer') {
      this.s.put('rl_' + P.hash(tx.contactKey), { id: 'rl_' + P.hash(tx.contactKey), contactKey: tx.contactKey, category: category, direction: tx.direction, createdAt: this.now().toISOString() });
      this.txs().forEach(function (t) {
        if (t.id !== txId && t.contactKey === tx.contactKey && !t.category && t.direction === tx.direction && t.type !== 'transfer') {
          self._change(t, 'category', category); t.categorySource = 'rule'; self.s.put(t.id, t); applied++;
        }
      });
    }
    return applied;
  };
  C.deleteRule = function (id) { this.s.del(id); this.audit('rule.deleted', id); };

  /* ----------------------------------------------------- review reasons */
  C.reviewReasons = function (tx) {
    var r = [];
    if (tx.type === 'adjustment') return r;
    if (tx.amount == null) r.push({ code: 'incomplete', label: 'Incomplete message — amount missing' });
    if (tx.provider === 'unknown' && tx.method !== 'manual' && tx.method !== 'statement') r.push({ code: 'provider', label: 'Unknown provider' });
    if (tx.dupOf) r.push({ code: 'duplicate', label: 'Possible duplicate' });
    if (tx.type !== 'transfer') {
      var cand = this.transferCandidates(tx);
      if (cand.length) r.push({ code: 'transfer', label: 'Possible internal transfer', candidate: cand[0] });
      var cc = this.contact(tx.contactKey);
      // Money arrived from one of YOUR banks but that bank's SMS hasn't: say so plainly.
      var ownSource = tx.intermediary && tx.intermediary.id && this.accounts().some(function (a) { return a.provider === tx.intermediary.id && a.owned === true; });
      if (ownSource && !cand.length && tx.direction === 'in' && tx.originalSenderKnown === false) r.push({ code: 'missing_peer', label: 'If you sent this from your own ' + tx.intermediary.name + ' account, its SMS has not arrived — paste it from Messages (Add SMS) so both sides match' });
      if (tx.originalSenderKnown === false && tx.direction === 'in' && (!cc || (cc.kind === 'institution' && !cc.displayName)) && !cand.length && !ownSource) r.push({ code: 'sender', label: 'Unknown sender (came via ' + (tx.intermediary ? tx.intermediary.name : 'a bank') + ')' });
      if (!tx.category && !cand.length) r.push({ code: 'category', label: 'Unclear category' });
      if (!tx.contactKey && tx.method !== 'manual' && tx.method !== 'statement') r.push({ code: 'counterparty', label: tx.direction === 'in' ? 'Unknown sender' : 'Unknown recipient' });
    }
    if (!tx.accountId) r.push({ code: 'account', label: 'Missing account' });
    if (tx.confidence != null && tx.confidence < 0.6 && tx.method !== 'manual') r.push({ code: 'confidence', label: 'Low parsing confidence' });
    return r;
  };
  C.needsReview = function (tx) { return tx.status !== 'confirmed' && this.reviewReasons(tx).length > 0; };
  C.reviewQueue = function () { var self = this; return this.txs().filter(function (t) { return self.needsReview(t); }).sort(function (a, b) { return sortKey(b).localeCompare(sortKey(a)); }); };

  /* --------------------------------------------------- transfer matching */
  C.transferCandidates = function (tx) {
    if (tx.transferId || tx.notTransfer || tx.amount == null || !tx.direction || tx.type === 'adjustment') return [];
    var self = this, me = this.s.get(tx.accountId), t0 = dtOf(tx), out = [];
    this.txs().forEach(function (o) {
      if (o.id === tx.id || o.transferId || o.notTransfer || o.accountId === tx.accountId || o.direction === tx.direction || o.amount == null) return;
      if ((o.currency || 'ETB') !== (tx.currency || 'ETB')) return;
      if (Math.abs(o.amount - tx.amount) > 0.009) return;
      var hours = Math.abs(dtOf(o) - t0) / 3.6e6;
      var loose = o.dateSource === 'received' || tx.dateSource === 'received';
      if (hours > (loose ? 72 : 36)) return;
      var score = 0.5, why = ['same amount ' + tx.amount.toFixed(2)];
      if (hours <= 0.5) { score += 0.2; why.push('within 30 minutes'); } else if (hours <= 24) { score += 0.1; why.push('same day'); }
      var oa = self.s.get(o.accountId);
      var inst = (tx.intermediary && tx.intermediary.id) || null, oinst = (o.intermediary && o.intermediary.id) || null;
      if ((inst && oa && inst === oa.provider) || (oinst && me && oinst === me.provider)) { score += 0.3; why.push('message names the other institution'); }
      var holderA = me && me.holder && slug(me.holder), holderB = oa && oa.holder && slug(oa.holder);
      if ((holderA && slug(o.counterpartyName || '') === holderA) || (holderB && slug(tx.counterpartyName || '') === holderB)) { score += 0.2; why.push('counterparty is the account holder'); }
      if (score >= 0.7) out.push({ id: o.id, score: r2(Math.min(1, score)), why: why });
    });
    return out.sort(function (a, b) { return b.score - a.score; });
  };
  C.linkTransfer = function (aId, bId, markOwned) {
    var a = this.s.get(aId), b = this.s.get(bId); if (!a || !b) return null;
    var out = a.direction === 'out' ? a : b, inn = out === a ? b : a;
    var id = 'tr_' + P.hash(out.id + '>' + inn.id);
    var tr = { id: id, outTx: out.id, inTx: inn.id, fromAccount: out.accountId, toAccount: inn.accountId, principal: out.amount, fees: out.chargesTotal || 0, totalDebited: this.movement(out) == null ? null : -this.movement(out), totalCredited: this.movement(inn), currency: out.currency || 'ETB', createdAt: this.now().toISOString() };
    this.s.put(id, tr);
    var self = this;
    [[out, inn], [inn, out]].forEach(function (p) {
      var t = p[0];
      self._change(t, 'type', 'transfer');
      t.transferId = id; t.transferPeer = p[1].id; t.category = 'Transfer'; t.categorySource = 'transfer';
      self.s.put(t.id, t);
    });
    if (markOwned) [out.accountId, inn.accountId].forEach(function (acId) { var ac = self.s.get(acId); if (ac && ac.owned !== true) { ac.owned = true; self.s.put(acId, ac); } });
    var fa = this.s.get(out.accountId), ta = this.s.get(inn.accountId);
    this.audit('transfer.linked', (fa ? fa.name : '?') + ' → ' + (ta ? ta.name : '?') + ' ' + tr.principal);
    this.notify('transfer', 'Internal transfer ' + tr.principal.toFixed(2) + ' ' + tr.currency + ': ' + (fa ? fa.name : '?') + ' → ' + (ta ? ta.name : '?') + (tr.fees ? ' (fees ' + tr.fees.toFixed(2) + ')' : ''), out.id);
    return tr;
  };
  C.unlinkTransfer = function (trId) {
    var tr = this.s.get(trId); if (!tr) return;
    var self = this;
    [tr.outTx, tr.inTx].forEach(function (id) {
      var t = self.s.get(id); if (!t) return;
      self._change(t, 'type', t.direction === 'in' ? 'income' : 'expense');
      t.transferId = null; t.transferPeer = null; t.category = null; t.categorySource = null; t.status = 'review';
      self.s.put(id, t);
    });
    this.s.del(trId); this.audit('transfer.unlinked', trId);
  };
  C.transfers = function () { return this.s.list('tr_'); };

  /* ------------------------------------------------------------ ingestion */
  /* Accepts a block that may hold several messages. Lines starting with "@@ "
   * carry the receive time written by the iPhone Shortcut. */
  C.ingestBlock = function (block, method) {
    var chunks = String(block || '').replace(/\r/g, '').split(/\n\s*(?:-{3,}|={3,})\s*\n|\n\s*\n+|(?=^@@ )/m);
    var res = { added: [], duplicates: [], review: [], unrecognised: [] }, self = this;
    chunks.forEach(function (ch) {
      ch = ch.trim(); if (!ch) return;
      var receivedAt = null, m = /^@@\s*(.+)$/m.exec(ch);
      if (m) { receivedAt = m[1].trim(); ch = ch.replace(/^@@.*$/m, '').trim(); }
      if (ch.length < 20) return;
      var r = self.ingest(ch, { method: method, receivedAt: receivedAt });
      if (r.status === 'duplicate') res.duplicates.push(r);
      else if (r.status === 'unrecognised') res.unrecognised.push(r);
      else { res.added.push(r); if (r.review) res.review.push(r); }
    });
    return res;
  };

  C.ingest = function (text, o) {
    o = o || {};
    var now = this.now();
    var norm = P.normalizeForHash(text);
    var rawId = 'raw_' + P.hash(norm);
    var existingRaw = this.s.get(rawId);
    if (existingRaw) return { status: 'duplicate', txId: existingRaw.txId, reason: 'This exact message was already recorded.' };

    // STEP 2-4: provider, template, fields
    var p = P.parseMessage(text, { receivedAt: o.receivedAt || now.toISOString() });
    var raw = { id: rawId, text: text, method: o.method || 'paste', receivedAt: o.receivedAt || now.toISOString(), createdAt: now.toISOString(), provider: p.provider, template: p.template, txId: null, status: 'parsed' };

    if (p.amount == null && p.total == null && p.provider === 'unknown') {
      raw.status = 'unrecognised';
      this.s.put(rawId, raw);
      this.notify('failure', 'A message could not be recognised as a transaction. It is kept under Integrations → Unrecognised.');
      return { status: 'unrecognised', rawId: rawId, parsed: p };
    }

    // STEP 9 (hard): same provider reference = same transaction
    var idKey = p.reference ? p.provider + ':' + p.reference.toUpperCase() : 'h:' + P.hash(norm);
    var txId = 'tx_' + P.hash(idKey);
    if (this.s.get(txId)) {
      raw.status = 'duplicate'; raw.txId = txId; this.s.put(rawId, raw);
      this.notify('duplicate', 'Duplicate skipped: reference ' + (p.reference || '') + ' is already recorded.', txId);
      return { status: 'duplicate', txId: txId, reason: 'Reference ' + p.reference + ' is already recorded.' };
    }

    // STEP 5: account
    var acr = this.findOrCreateAccount(p), ac = acr.account;
    // STEP 7: contact
    var ck = this.contactKeyFor(p);
    this.touchContact(ck, p);
    // STEP 8: category
    var cat = this.suggestCategory(p, ck);

    var tx = {
      id: txId, rawId: rawId, provider: p.provider, providerName: p.providerName, template: p.template,
      accountId: ac.id, direction: p.direction, type: p.type, amount: p.amount, currency: p.currency,
      charges: p.charges, chargesTotal: p.chargesTotal, total: p.total, totalDerived: p.totalDerived, principalSuggestion: p.principalSuggestion,
      reference: p.reference, date: p.date, time: p.time, dateSource: p.dateSource,
      contactKey: ck, counterpartyName: p.counterparty.name, counterpartyKind: p.counterparty.kind, counterpartyId: p.counterparty.id,
      intermediary: p.intermediary, originalSenderKnown: p.originalSenderKnown, accountHolder: p.account.holder,
      balanceAfter: p.balanceAfter, details: p.details, description: p.description || null,
      category: cat.category, categorySource: cat.source,
      confidence: p.confidence, issues: p.issues, missing: p.missing,
      method: o.method || 'paste', createdAt: now.toISOString(), status: 'pending', notes: '', transferId: null, transferPeer: null, dupOf: null, history: []
    };

    // STEP 9 (soft): same account + amount + direction + resulting balance
    var self = this;
    var dup = this.txs().filter(function (t) {
      return t.accountId === tx.accountId && t.direction === tx.direction && t.amount === tx.amount && t.balanceAfter != null && t.balanceAfter === tx.balanceAfter;
    })[0];
    if (dup) tx.dupOf = dup.id;

    // STEP 11: save original + record (kept separately)
    raw.txId = txId;
    this.s.put(rawId, raw);
    this.s.put(txId, tx);
    ac.lastSync = now.toISOString();
    if (ac.openingBalance == null && tx.balanceAfter != null) {
      var mv = this.movement(tx);
      if (mv != null) { ac.openingBalance = r2(tx.balanceAfter - mv); ac.openingDate = tx.date; ac.openingSource = 'derived from first message'; }
    }
    this.s.put(ac.id, ac);

    // Pasted later without a date in the message: place it by its balance.
    if (tx.dateSource === 'received' && tx.method !== 'shortcut-live') this.placeByBalance(txId);

    // STEP 10: internal transfer matching
    var cands = this.transferCandidates(tx), linked = null;
    if (cands.length && cands[0].score >= 0.8) {
      var other = this.s.get(cands[0].id), oa = this.s.get(other.accountId);
      if (ac.owned === true && oa && oa.owned === true) linked = this.linkTransfer(tx.id, other.id, false);
    }

    // STEP 14: confirm or send to review
    tx = this.s.get(txId);
    var reasons = this.reviewReasons(tx);
    var autoOk = reasons.length === 0 && (tx.confidence >= this.settings().autoSaveThreshold);
    tx.status = autoOk ? 'confirmed' : 'review';
    this.s.put(txId, tx);

    // STEP 13: notifications
    var amt = tx.amount != null ? tx.amount.toFixed(2) + ' ' + tx.currency : 'unknown amount';
    if (!linked) {
      if (tx.direction === 'in') this.notify(tx.type === 'refund' ? 'refund' : 'received', 'Received ' + amt + ' — ' + this.contactName(tx) + ' → ' + ac.name, txId);
      else if (tx.direction === 'out') this.notify('sent', 'Sent ' + amt + ' to ' + this.contactName(tx) + ' from ' + ac.name + (tx.chargesTotal ? ' (+' + tx.chargesTotal.toFixed(2) + ' charges)' : ''), txId);
    }
    if (tx.dupOf) this.notify('duplicate', 'Possible duplicate: ' + amt + ' on ' + ac.name, txId);
    if (tx.status === 'review') this.notify('review', 'Needs review: ' + reasons.map(function (x) { return x.label; }).join('; '), txId);
    var unusual = this.isUnusual(tx);
    if (unusual) this.notify('unusual', 'Unusual: ' + unusual, txId);
    var rec = this.isRecurring(tx);
    if (rec) this.notify('recurring', 'Recurring payment: ' + this.contactName(tx) + ' (' + rec + ' times)', txId);

    return { status: 'added', txId: txId, review: tx.status === 'review', reasons: reasons, linked: linked, parsed: p, newAccount: acr.created };
  };

  C.addManual = function (f) {
    var now = this.now(), id = 'tx_' + uid();
    var charges = [];
    if (+f.charges) charges.push({ type: 'service_charge', label: 'Charges', amount: r2(+f.charges), rate: null });
    var ct = charges.length ? charges[0].amount : 0;
    var ck = f.counterparty ? 'n:' + slug(f.counterparty) : null;
    if (ck) this.touchContact(ck, { counterparty: { name: f.counterparty, kind: 'person' } });
    var tx = {
      id: id, rawId: null, provider: 'manual', providerName: 'Manual', template: 'manual', accountId: f.accountId, direction: f.direction,
      type: f.type || (f.direction === 'in' ? 'income' : 'expense'), amount: r2(+f.amount), currency: (this.s.get(f.accountId) || {}).currency || 'ETB',
      charges: charges, chargesTotal: ct, total: r2(+f.amount + (f.direction === 'out' ? ct : 0)), reference: f.reference || null,
      date: f.date || ymd(now), time: f.time || hms(now), dateSource: 'entered', contactKey: ck, counterpartyName: f.counterparty || null, counterpartyKind: 'person',
      intermediary: null, originalSenderKnown: true, balanceAfter: f.balanceAfter == null || f.balanceAfter === '' ? null : +f.balanceAfter, details: {},
      description: f.description || null, category: f.category || null, categorySource: f.category ? 'user' : null, confidence: 1, issues: [], missing: [],
      method: f.method || 'manual', createdAt: now.toISOString(), status: 'confirmed', notes: f.notes || '', transferId: null, transferPeer: null, dupOf: null, history: []
    };
    if (f.importKey) { tx.id = id = 'tx_' + P.hash(f.importKey); if (this.s.get(id)) return null; }
    this.s.put(id, tx);
    if (tx.type !== 'adjustment' && !tx.category) { tx.status = 'review'; this.s.put(id, tx); }
    this.audit('tx.created', (f.method || 'manual') + ' ' + tx.amount);
    return tx;
  };

  /* ---------------------------------------------------------- editing */
  C._change = function (tx, field, val) {
    var from = tx[field];
    if (JSON.stringify(from) === JSON.stringify(val)) return;
    tx.history = (tx.history || []).concat([{ at: this.now().toISOString(), field: field, from: from === undefined ? null : from, to: val }]);
    tx[field] = val;
  };
  C.updateTx = function (id, patch) {
    var tx = this.s.get(id), self = this; if (!tx) return;
    Object.keys(patch).forEach(function (k) { self._change(tx, k, patch[k]); });
    if (patch.amount != null && tx.direction === 'out') tx.total = r2(tx.amount + (tx.chargesTotal || 0));
    if (patch.amount != null && tx.direction === 'in') tx.total = tx.amount;
    this.s.put(id, tx);
    this.audit('tx.edited', id + ': ' + Object.keys(patch).join(', '));
    return tx;
  };
  C.confirmTx = function (id) { var tx = this.s.get(id); if (!tx) return; this._change(tx, 'status', 'confirmed'); this.s.put(id, tx); };
  C.deleteTx = function (id) {
    var tx = this.s.get(id); if (!tx) return;
    if (tx.transferId) this.unlinkTransfer(tx.transferId);
    tx = this.s.get(id);
    // Keep a copy so it can be restored from "Recently deleted".
    var trash = this.s.get('meta_trash') || { items: [] };
    trash.items.unshift({ at: this.now().toISOString(), tx: tx, accountName: (this.s.get(tx.accountId) || {}).name || null });
    trash.items = trash.items.slice(0, 100);
    this.s.put('meta_trash', trash);
    this.s.del(id);
    if (tx.rawId) { var raw = this.s.get(tx.rawId); if (raw) { raw.status = 'deleted'; raw.txId = null; this.s.put(raw.id, raw); } }
    this.audit('tx.deleted', id + ' ' + tx.amount + ' ' + (tx.reference || ''));
  };
  C.trash = function () { return (this.s.get('meta_trash') || { items: [] }).items; };
  /* Puts a deleted transaction back (onto another account if its own was deleted). */
  C.restoreTx = function (txId, fallbackAccountId) {
    var trash = this.s.get('meta_trash') || { items: [] };
    var i = trash.items.findIndex(function (x) { return x.tx && x.tx.id === txId; });
    if (i < 0) return { ok: false, reason: 'not_in_trash' };
    var tx = trash.items[i].tx;
    if (this.s.get(tx.id)) return { ok: false, reason: 'already_exists' };
    if (!this.s.get(tx.accountId)) {
      if (!fallbackAccountId || !this.s.get(fallbackAccountId)) return { ok: false, reason: 'account_missing' };
      tx.accountId = fallbackAccountId;
    }
    tx.transferId = null; tx.transferPeer = null;
    if (tx.type === 'transfer') tx.type = tx.direction === 'in' ? 'income' : 'expense';
    tx.status = 'review';
    tx.history = (tx.history || []).concat([{ at: this.now().toISOString(), field: 'restored', from: null, to: true }]);
    this.s.put(tx.id, tx);
    if (tx.rawId) { var raw = this.s.get(tx.rawId); if (raw) { raw.status = 'parsed'; raw.txId = tx.id; this.s.put(raw.id, raw); } }
    trash.items.splice(i, 1); this.s.put('meta_trash', trash);
    this.audit('tx.restored', tx.id + ' ' + tx.amount);
    return { ok: true, tx: tx };
  };
  /* Sets the total fees on a transaction (replaces the itemised charges). */
  C.setFees = function (id, fees) {
    var tx = this.s.get(id); if (!tx) return null;
    fees = r2(Math.max(0, +fees || 0));
    this._change(tx, 'charges', fees ? [{ type: 'service_charge', label: 'Fees (entered by you)', amount: fees, rate: null }] : []);
    tx.chargesTotal = fees;
    if (tx.amount != null) tx.total = tx.direction === 'out' ? r2(tx.amount + fees) : tx.amount;
    this.s.put(id, tx);
    if (tx.transferId) { var tr = this.s.get(tx.transferId); if (tr && tr.outTx === id) { tr.fees = fees; tr.totalDebited = tx.total; this.s.put(tr.id, tr); } }
    this.audit('tx.edited', id + ': fees ' + fees);
    return tx;
  };
  /* Names the sender/recipient of one transaction (and remembers the contact). */
  C.setCounterparty = function (id, name) {
    var tx = this.s.get(id); if (!tx || !name) return null;
    name = String(name).trim();
    var key = 'n:' + slug(name);
    this.touchContact(key, { counterparty: { name: name, kind: 'person' } });
    this._change(tx, 'counterpartyName', name);
    tx.contactKey = key; tx.counterpartyKind = 'person'; tx.originalSenderKnown = true;
    this.s.put(id, tx);
    return tx;
  };
  /* Re-reads a transaction's original SMS with the current reader and applies
   * what changed. Keeps your category, notes and transfer link. */
  C.reparseTx = function (id) {
    var tx = this.s.get(id); if (!tx || !tx.rawId) return { ok: false, reason: 'no_message' };
    var raw = this.s.get(tx.rawId); if (!raw || !raw.text) return { ok: false, reason: 'no_message' };
    var p = P.parseMessage(raw.text, { receivedAt: raw.receivedAt });
    var self = this, changed = [];
    function set(field, val) { if (val === undefined) return; if (JSON.stringify(tx[field]) !== JSON.stringify(val)) { self._change(tx, field, val); changed.push(field); } }
    set('provider', p.provider); set('providerName', p.providerName); set('template', p.template);
    if (p.amount != null) set('amount', p.amount);
    set('charges', p.charges); set('chargesTotal', p.chargesTotal);
    if (p.total != null) set('total', p.total);
    if (p.reference) set('reference', p.reference);
    if (p.balanceAfter != null) set('balanceAfter', p.balanceAfter);
    if (p.dateSource === 'message') { set('date', p.date); set('time', p.time); set('dateSource', 'message'); }
    if (tx.type !== 'transfer') { if (p.direction) set('direction', p.direction); }
    var ck = this.contactKeyFor(p);
    if (ck && ck !== tx.contactKey) { this.touchContact(ck, p); set('contactKey', ck); set('counterpartyName', p.counterparty.name); set('counterpartyKind', p.counterparty.kind); }
    set('intermediary', p.intermediary); set('originalSenderKnown', p.originalSenderKnown);
    set('details', Object.assign({}, tx.details || {}, p.details || {}));
    set('issues', p.issues); set('missing', p.missing); set('confidence', p.confidence);
    this.s.put(id, tx);
    if (p.account.last4) {
      var acc = this.findOrCreateAccount(p).account;
      if (acc && acc.id !== tx.accountId) { this.moveTx(id, acc.id); changed.push('accountId'); }
    }
    this.audit('tx.reread', id + ': ' + (changed.join(', ') || 'no changes'));
    return { ok: true, changed: changed };
  };
  /* A message without its own date (CBE never sends one) that is pasted or
   * imported later would otherwise sit at the paste time, out of order. The
   * balance it states tells us where it belongs: right after the transaction
   * that left exactly the balance it started from. Returns true if moved. */
  C.placeByBalance = function (txId) {
    var tx = this.s.get(txId); if (!tx || tx.balanceAfter == null || tx.dateSource === 'message') return false;
    var mv = this.movement(tx); if (mv == null) return false;
    var startBal = r2(tx.balanceAfter - mv), self = this;
    var list = this.accountTxs(tx.accountId).filter(function (t) { return t.id !== tx.id; });
    for (var i = 0; i < list.length; i++) {
      var a = list[i];
      if (a.balanceAfter == null || Math.abs(a.balanceAfter - startBal) > 0.011) continue;
      // the next stated balance must follow on from this message's balance
      var run = tx.balanceAfter, ok = false, j;
      for (j = i + 1; j < list.length; j++) {
        var m2 = self.movement(list[j]); if (m2 == null) break;
        run = r2(run + m2);
        if (list[j].balanceAfter != null) { ok = Math.abs(run - list[j].balanceAfter) <= 0.011; break; }
      }
      if (j >= list.length) return false; // already the latest: its own time is fine
      if (!ok) continue;
      var b = list[i + 1], when;
      if (b && b.date === a.date && a.time && b.time) {
        var s = function (t) { var p = t.split(':'); return (+p[0]) * 3600 + (+p[1]) * 60 + (+p[2] || 0); };
        var mid = Math.floor((s(a.time) + s(b.time)) / 2);
        when = { date: a.date, time: pad(Math.floor(mid / 3600)) + ':' + pad(Math.floor(mid / 60) % 60) + ':' + pad(mid % 60) };
      } else when = { date: a.date, time: a.time || '00:00:00' };
      if (when.date === tx.date && when.time === tx.time) return false;
      this._change(tx, 'date', when.date); this._change(tx, 'time', when.time);
      tx.dateSource = 'balance';
      this.s.put(tx.id, tx);
      this.audit('tx.placed', tx.id + ' placed at ' + when.date + ' ' + when.time + ' from its balance');
      return true;
    }
    return false;
  };
  /* Accounts whose FLOWTRACK balance differs from the bank's latest stated balance. */
  C.balanceMismatches = function () {
    var self = this;
    return this.accounts().map(function (a) { return { account: a, b: self.accountBalance(a), gaps: self.balanceChain(a.id) }; })
      .filter(function (x) { return x.b.diff != null && Math.abs(x.b.diff) >= 0.01; });
  };
  /* Makes FLOWTRACK's balance equal the bank's by changing the opening balance
   * (use when the starting figure was wrong, not when a message is missing). */
  C.matchOpeningToBank = function (acId) {
    var a = this.s.get(acId), b = this.accountBalance(a);
    if (b.diff == null) return null;
    var opening = r2((a.openingBalance || 0) + b.diff);
    this.updateAccount(acId, { openingBalance: opening, openingSource: 'set so FLOWTRACK matches the bank' });
    return opening;
  };
  C.dismissDuplicate = function (id) { var tx = this.s.get(id); if (!tx) return; this._change(tx, 'dupOf', null); this.s.put(id, tx); };
  C.purgeRawOlderThan = function (days) {
    var cutoff = this.now().getTime() - days * 864e5, n = 0, self = this;
    this.raws().forEach(function (r) { if (new Date(r.createdAt).getTime() < cutoff) { self.s.del(r.id); n++; } });
    this.audit('raw.purged', n + ' messages older than ' + days + ' days');
    return n;
  };

  /* ----------------------------------------------------- insight helpers */
  C.isUnusual = function (tx) {
    if (tx.amount == null || tx.direction !== 'out' || tx.type === 'transfer') return null;
    var hist = this.txs().filter(function (t) { return t.id !== tx.id && t.direction === 'out' && t.amount != null && t.type !== 'transfer'; }).map(function (t) { return t.amount; });
    if (hist.length < 8) return null;
    var mean = hist.reduce(function (s, x) { return s + x; }, 0) / hist.length;
    var sd = Math.sqrt(hist.reduce(function (s, x) { return s + (x - mean) * (x - mean); }, 0) / hist.length);
    if (tx.amount > mean + 3 * sd && tx.amount > 2 * mean) return tx.amount.toFixed(2) + ' is far above your usual payment (' + mean.toFixed(0) + ' average).';
    return null;
  };
  C.isRecurring = function (tx) {
    if (!tx.contactKey || tx.direction !== 'out' || tx.amount == null) return 0;
    var same = this.txs().filter(function (t) { return t.contactKey === tx.contactKey && t.direction === 'out' && t.amount != null && Math.abs(t.amount - tx.amount) <= Math.max(1, tx.amount * 0.1); });
    var months = {}; same.forEach(function (t) { months[(t.date || '').slice(0, 7)] = 1; });
    return Object.keys(months).length >= 3 ? same.length : 0;
  };
  C.recurringPayments = function () {
    var self = this, groups = {};
    this.txs().forEach(function (t) { if (t.contactKey && t.direction === 'out' && t.amount != null && t.type !== 'transfer') (groups[t.contactKey] = groups[t.contactKey] || []).push(t); });
    return Object.keys(groups).map(function (k) {
      var g = groups[k], months = {};
      g.forEach(function (t) { months[(t.date || '').slice(0, 7)] = 1; });
      var avg = g.reduce(function (s, t) { return s + t.amount; }, 0) / g.length;
      return { key: k, name: self.contactName(g[0]), count: g.length, months: Object.keys(months).length, average: r2(avg), last: g.map(function (t) { return t.date; }).sort().pop() };
    }).filter(function (x) { return x.months >= 2 && x.count >= 2; }).sort(function (a, b) { return b.count - a.count; });
  };

  /* ---------------------------------------------------------- periods */
  C.period = function (key, from, to) {
    var d = this.now(), t = ymd(d), day = 864e5;
    function back(n) { return ymd(new Date(d.getTime() - n * day)); }
    var dow = (d.getDay() + 6) % 7; // Monday = 0
    switch (key) {
      case 'today': return [t, t];
      case 'yesterday': return [back(1), back(1)];
      case 'week': return [back(dow), t];
      case 'lastweek': return [back(dow + 7), back(dow + 1)];
      case 'month': return [t.slice(0, 8) + '01', t];
      case 'lastmonth': { var lm = new Date(d.getFullYear(), d.getMonth() - 1, 1), le = new Date(d.getFullYear(), d.getMonth(), 0); return [ymd(lm), ymd(le)]; }
      case '3months': return [ymd(new Date(d.getFullYear(), d.getMonth() - 2, 1)), t];
      case 'year': return [d.getFullYear() + '-01-01', t];
      case 'custom': return [from || '0000-01-01', to || '9999-12-31'];
      default: return ['0000-01-01', '9999-12-31'];
    }
  };
  C.inRange = function (txs, range) { return txs.filter(function (t) { return t.date && t.date >= range[0] && t.date <= range[1]; }); };
  C.monthly = function (n) {
    var d = this.now(), out = [], self = this, all = this.txs();
    for (var i = n - 1; i >= 0; i--) {
      var m = new Date(d.getFullYear(), d.getMonth() - i, 1), key = ymd(m).slice(0, 7);
      var s = self.summarize(all.filter(function (t) { return (t.date || '').slice(0, 7) === key && (t.currency || 'ETB') === 'ETB'; })).ETB || { income: 0, expenses: 0, net: 0 };
      out.push({ month: key, income: s.income, expenses: s.expenses, net: s.net });
    }
    return out;
  };

  /* ------------------------------------------------------- assistant */
  /* Deterministic: every figure comes from recorded transactions, and the
   * answer lists the transactions it used. Unknown questions are declined. */
  C.ask = function (q) {
    var self = this, s = String(q || '').toLowerCase().trim();
    var all = this.txs();
    var periodKey = /\btoday\b/.test(s) ? 'today' : /yesterday/.test(s) ? 'yesterday' : /last week/.test(s) ? 'lastweek' : /this week/.test(s) ? 'week' :
      /last month/.test(s) && !/this month/.test(s) ? 'lastmonth' : /this month/.test(s) ? 'month' : /three months|3 months/.test(s) ? '3months' : /this year/.test(s) ? 'year' : 'all';
    var range = this.period(periodKey), label = { today: 'today', yesterday: 'yesterday', week: 'this week', lastweek: 'last week', month: 'this month', lastmonth: 'last month', '3months': 'in the last three months', year: 'this year', all: 'in all recorded transactions' }[periodKey];
    var inP = this.inRange(all, range);
    function money(n, c) { return (n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' ' + (c || 'ETB'); }
    function ids(list) { return list.map(function (t) { return t.id; }); }
    var cats = this.categories(), catList = cats.income.concat(cats.expense);
    var numMatch = /([0-9][0-9,]*(?:\.[0-9]+)?)\s*(?:k\b)?/.exec(s.replace(/birr|etb/g, ''));
    var n = numMatch ? parseFloat(numMatch[1].replace(/,/g, '')) * (/\d\s*k\b/.test(s) ? 1000 : 1) : null;

    if (/compare/.test(s) && /month/.test(s)) {
      var a = this.summarize(this.inRange(all, this.period('month'))).ETB || {}, b = this.summarize(this.inRange(all, this.period('lastmonth'))).ETB || {};
      var diff = r2((a.expenses || 0) - (b.expenses || 0));
      return { text: 'Spending this month: ' + money(a.expenses) + '. Last month: ' + money(b.expenses) + '. ' + (diff === 0 ? 'No change.' : (diff > 0 ? 'Up ' : 'Down ') + money(Math.abs(diff)) + '.') + ' Income this month ' + money(a.income) + ' vs ' + money(b.income) + ' last month.', ids: [] };
    }
    if (/highest balance|which account|balances?\b/.test(s) && !/spen|receiv/.test(s)) {
      var rows = this.accounts().map(function (ac) { var bb = self.accountBalance(ac); return { ac: ac, bal: bb.reported != null ? bb.reported : bb.calculated }; }).filter(function (x) { return x.bal != null; }).sort(function (x, y) { return y.bal - x.bal; });
      if (!rows.length) return { text: 'No account balances have been recorded yet.', ids: [] };
      return { text: rows.map(function (x, i) { return (i === 0 ? 'Highest: ' : '') + x.ac.name + ' — ' + money(x.bal, x.ac.currency) + ' (last bank-reported balance)'; }).join('\n'), ids: [] };
    }
    if (/bank charge|fees?\b|service charge/.test(s)) {
      var withC = inP.filter(function (t) { return t.chargesTotal; });
      var tot = r2(withC.reduce(function (x, t) { return x + t.chargesTotal; }, 0));
      return { text: 'Bank charges ' + label + ': ' + money(tot) + ' across ' + withC.length + ' transaction(s).', ids: ids(withC) };
    }
    if (/internal transfer|transfers\b/.test(s)) {
      var tr = inP.filter(function (t) { return t.type === 'transfer' && t.direction === 'out'; });
      return { text: tr.length ? tr.length + ' internal transfer(s) ' + label + ', principal ' + money(tr.reduce(function (x, t) { return x + t.amount; }, 0)) + '. These are excluded from income and expenses.' : 'No internal transfers ' + label + '.', ids: ids(tr) };
    }
    if (/unidentified|unknown|needs review|review|uncategori/.test(s)) {
      var rq = this.reviewQueue();
      return { text: rq.length ? rq.length + ' transaction(s) still need review.' : 'Nothing needs review.', ids: ids(rq) };
    }
    var whoSent = /who (?:sent|paid) me/.test(s);
    if (whoSent && n != null) {
      var hits = all.filter(function (t) { return t.direction === 'in' && t.amount != null && Math.abs(t.amount - n) < 0.01; });
      return { text: hits.length ? hits.map(function (t) { return money(t.amount) + ' on ' + t.date + ' from ' + self.contactName(t) + ' → ' + (self.account(t.accountId) || {}).name; }).join('\n') : 'No incoming payment of exactly ' + money(n) + ' is recorded.', ids: ids(hits) };
    }
    if (/(above|over|more than|greater than|bigger than)/.test(s) && n != null) {
      var big = inP.filter(function (t) { return t.amount != null && t.amount > n && (/(payment|paid|spent|expense)/.test(s) ? t.direction === 'out' : true); });
      return { text: big.length + ' transaction(s) above ' + money(n) + ' ' + label + '.', ids: ids(big) };
    }
    // to / from a contact or institution
    var who = /(?:pay|paid|send|sent|give|gave)\s+(?:to\s+)?([a-z][a-z .'-]{2,})/.exec(s) || /\bto\s+([a-z][a-z .'-]{2,})/.exec(s) || /\bfrom\s+([a-z][a-z .'-]{2,})/.exec(s);
    if (who) {
      var name = who[1].replace(/\b(this|last|today|yesterday|month|week|year|in|on|all)\b.*$/, '').trim();
      var inst = P.matchInstitution(name);
      if (inst && /from|show|transactions/.test(s)) {
        var it = inP.filter(function (t) { return t.provider === inst.id || (t.intermediary && t.intermediary.id === inst.id); });
        return { text: it.length + ' transaction(s) involving ' + inst.name + ' ' + label + '.', ids: ids(it) };
      }
      if (name.length >= 3) {
        var matches = inP.filter(function (t) { return slug(self.contactName(t)).indexOf(slug(name)) >= 0 || slug(t.counterpartyName || '').indexOf(slug(name)) >= 0; });
        if (matches.length) {
          var paid = r2(matches.filter(function (t) { return t.direction === 'out' && t.amount != null; }).reduce(function (x, t) { return x + t.amount; }, 0));
          var got = r2(matches.filter(function (t) { return t.direction === 'in' && t.amount != null; }).reduce(function (x, t) { return x + t.amount; }, 0));
          return { text: 'Matching "' + name + '" ' + label + ': paid ' + money(paid) + ', received ' + money(got) + ' (' + matches.length + ' transaction(s)).', ids: ids(matches) };
        }
        return { text: 'No transactions with a contact matching "' + name + '" ' + label + '.', ids: [] };
      }
    }
    var cat = catList.filter(function (c) { return s.indexOf(c.toLowerCase()) >= 0 || s.indexOf(c.toLowerCase().replace(/s$/, '')) >= 0; })[0];
    if (/spen|spent|expense|cost|pay|paid/.test(s)) {
      if (cat) {
        var ct = inP.filter(function (t) { return self.isExpense(t) && t.category === cat; });
        return { text: 'Spent on ' + cat + ' ' + label + ': ' + money(ct.reduce(function (x, t) { return x + (t.amount || 0); }, 0)) + ' (' + ct.length + ' transaction(s)).', ids: ids(ct) };
      }
      var sm = this.summarize(inP).ETB || {};
      var ex = inP.filter(function (t) { return self.isExpense(t) || t.chargesTotal; });
      return { text: 'Spent ' + label + ': ' + money(sm.expenses) + ' (' + money(sm.expensePrincipal) + ' payments + ' + money(sm.charges) + ' bank charges). Internal transfers are excluded.' + (sm.unresolvedCount ? ' ' + sm.unresolvedCount + ' transaction(s) have no amount in the message and are not included.' : ''), ids: ids(ex) };
    }
    if (/receiv|income|earn|got/.test(s)) {
      var inc = inP.filter(function (t) { return self.isIncome(t) && (!cat || t.category === cat); });
      return { text: 'Received ' + (cat ? 'as ' + cat + ' ' : '') + label + ': ' + money(inc.reduce(function (x, t) { return x + (t.amount || 0); }, 0)) + ' (' + inc.length + ' transaction(s), internal transfers excluded).', ids: ids(inc) };
    }
    if (/show|list|all/.test(s)) return { text: inP.length + ' transaction(s) ' + label + '.', ids: ids(inP) };
    return { text: 'I can only answer from your recorded transactions, and I did not understand that question. Try: "How much did I spend this month?", "How much did I pay to Selam?", "Show all payments above 10,000", "Which account has the highest balance?"', ids: [] };
  };

  /* ---------------------------------------------------- backup / restore */
  C.exportAll = function () {
    var out = {};
    ['tx_', 'raw_', 'ac_', 'ct_', 'rl_', 'tr_'].forEach(function (p) { this.s.list(p).forEach(function (d) { out[d.id || d._id] = d; }); }, this);
    ['meta_settings', 'meta_categories', 'meta_notifs', 'meta_audit', 'meta_trash'].forEach(function (k) { var v = this.s.get(k); if (v) out[k] = v; }, this);
    return { app: 'FLOWTRACK', version: 1, exportedAt: this.now().toISOString(), docs: out };
  };
  C.importAll = function (data) {
    if (!data || data.app !== 'FLOWTRACK' || !data.docs) throw new Error('Not a FLOWTRACK backup file.');
    var n = 0, self = this;
    Object.keys(data.docs).forEach(function (k) { if (/^(tx_|raw_|ac_|ct_|rl_|tr_|meta_)/.test(k)) { self.s.put(k, data.docs[k]); n++; } });
    this.audit('backup.restored', n + ' records');
    return n;
  };

  Core.DEFAULT_CATEGORIES = DEFAULT_CATEGORIES;
  Core.ymd = ymd;
  Core.r2 = r2;
  if (typeof module !== 'undefined' && module.exports) module.exports = Core; else root.FTCore = Core;
})(typeof globalThis !== 'undefined' ? globalThis : this);
