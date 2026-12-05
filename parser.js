/*
 * FLOWTRACK transaction message parser.
 *
 * Deterministic, provider-modular parsing of bank / mobile-money SMS.
 * - Each provider has `detect(text)` and `parse(text, ctx)`.
 * - Fields are extracted independently, so a partially obscured or new
 *   message variant still yields whatever IS present.
 * - Nothing is invented: a field the message does not contain stays null and
 *   is listed in `missing`, and the record is flagged for review.
 *
 * Add a new provider by pushing an object onto PROVIDERS (see the CBE and
 * telebirr entries for the shape).
 */
(function (root) {
  'use strict';

  var AMT = '([0-9][0-9,]*(?:\\.[0-9]{1,2})?)';

  function num(s) {
    if (s == null || s === '') return null;
    var n = parseFloat(String(s).replace(/,/g, ''));
    return isFinite(n) ? Math.round(n * 100) / 100 : null;
  }
  function r2(n) { return Math.round(n * 100) / 100; }
  function clean(s) { return s == null ? null : String(s).replace(/\s+/g, ' ').trim(); }
  function titleCase(s) {
    if (!s) return s;
    return s.toLowerCase().replace(/(^|[\s'-])([a-z])/g, function (m, a, b) { return a + b.toUpperCase(); });
  }
  function first(text, re, group) {
    var m = re.exec(text);
    return m ? m[group == null ? 1 : group] : null;
  }

  var MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
  function pad(n) { return (n < 10 ? '0' : '') + n; }

  /* Finds a date/time in the message. Day-first for slash dates (Ethiopian
   * providers use DD/MM/YYYY). Returns {date:'YYYY-MM-DD', time:'HH:MM:SS'|null}. */
  function findDateTime(text) {
    var m;
    m = /(\d{4})-(\d{2})-(\d{2})[ T]+(\d{1,2}:\d{2}(?::\d{2})?)?/.exec(text);
    if (m) return { date: m[1] + '-' + m[2] + '-' + m[3], time: normTime(m[4]) };
    m = /\b(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})\b(?:\s*(?:at\s*)?(\d{1,2}:\d{2}(?::\d{2})?))?/.exec(text);
    if (m) return { date: (m[3].length === 2 ? '20' + m[3] : m[3]) + '-' + pad(+m[2]) + '-' + pad(+m[1]), time: normTime(m[4]) };
    m = /\b(\d{1,2})[- ]([A-Za-z]{3})[a-z]*[- ,]+(\d{4})(?:\s*(?:at\s*)?(\d{1,2}:\d{2}(?::\d{2})?))?/.exec(text);
    if (m && MONTHS[m[2].toLowerCase()]) return { date: m[3] + '-' + pad(MONTHS[m[2].toLowerCase()]) + '-' + pad(+m[1]), time: normTime(m[4]) };
    return null;
  }
  function normTime(t) {
    if (!t) return null;
    var p = t.split(':');
    return pad(+p[0]) + ':' + p[1] + ':' + (p[2] || '00');
  }

  var INSTITUTIONS = [
    ['cbe', /commercial bank of ethiopia|\bcbe\b(?! ?birr)/i, 'Commercial Bank of Ethiopia'],
    ['telebirr', /tele ?birr/i, 'telebirr'],
    ['cbebirr', /cbe ?birr/i, 'CBE Birr'],
    ['awash', /awash/i, 'Awash Bank'],
    ['dashen', /dashen/i, 'Dashen Bank'],
    ['boa', /abyssinia|\bboa\b/i, 'Bank of Abyssinia'],
    ['wegagen', /wegagen/i, 'Wegagen Bank'],
    ['hibret', /hibret|united bank/i, 'Hibret Bank'],
    ['nib', /\bnib\b/i, 'Nib International Bank'],
    ['coop', /cooperative bank|coopbank/i, 'Cooperative Bank of Oromia'],
    ['zemen', /zemen/i, 'Zemen Bank'],
    ['bunna', /bunna/i, 'Bunna Bank'],
    ['berhan', /berhan/i, 'Berhan Bank'],
    ['abay', /\babay\b/i, 'Abay Bank'],
    ['enat', /\benat\b/i, 'Enat Bank'],
    ['oromia', /oromia (?:international )?bank/i, 'Oromia Bank'],
    ['lion', /lion (?:international )?bank/i, 'Lion International Bank'],
    ['amhara', /amhara bank/i, 'Amhara Bank'],
    ['mpesa', /m-?pesa|safaricom/i, 'M-PESA'],
    ['mbirr', /m-?birr/i, 'M-BIRR'],
    ['hellocash', /hello ?cash/i, 'HelloCash'],
    ['kacha', /kacha/i, 'Kacha']
  ];
  /* If a counterparty string is a known bank / wallet, returns {id,name}. */
  function matchInstitution(s) {
    if (!s) return null;
    for (var i = 0; i < INSTITUTIONS.length; i++) if (INSTITUTIONS[i][1].test(s)) return { id: INSTITUTIONS[i][0], name: INSTITUTIONS[i][2] };
    if (/\bbank\b|\bwallet\b|microfinance/i.test(s)) return { id: null, name: clean(s) };
    return null;
  }

  /* Keyword category hints (deterministic, before any learning). */
  var CATEGORY_HINTS = [
    [/\bfuel\b|plate number|benzine|diesel|petrol|gasoline|\bnoc\b|total ?energies/i, 'Fuel'],
    [/air ?time|data package|mobile package|ethio ?telecom|safaricom package/i, 'Utilities'],
    [/electric|\beeu\b|\bwater\b|utility/i, 'Utilities'],
    [/school|tuition|universit|college/i, 'Education'],
    [/hospital|clinic|pharma|medical/i, 'Healthcare'],
    [/\brent\b/i, 'Rent'],
    [/salary|payroll/i, 'Salary'],
    [/refund/i, 'Refunds'],
    [/restaurant|cafe|food|supermarket|grocery/i, 'Food'],
    [/ride|taxi|\bride\b|feres|zayride|transport/i, 'Transportation'],
    [/airline|ethiopian airlines|hotel/i, 'Travel']
  ];
  function categoryHint(text) {
    for (var i = 0; i < CATEGORY_HINTS.length; i++) if (CATEGORY_HINTS[i][0].test(text)) return CATEGORY_HINTS[i][1];
    return null;
  }

  function blank(providerId, providerName) {
    return {
      provider: providerId, providerName: providerName, template: null,
      direction: null, type: null,
      amount: null, currency: 'ETB', charges: [], chargesTotal: 0, total: null, totalDerived: false,
      principalSuggestion: null,
      reference: null, date: null, time: null, dateSource: null,
      account: { number: null, last4: null, holder: null },
      counterparty: { name: null, id: null, phone: null, account: null, kind: 'unknown' },
      intermediary: null, originalSenderKnown: true,
      balanceAfter: null, details: {}, description: null, categoryHint: null,
      confidence: 0, issues: [], missing: []
    };
  }

  function addCharge(r, type, label, amount, rate) {
    if (amount == null) return;
    r.charges.push({ type: type, label: label, amount: amount, rate: rate == null ? null : rate });
  }

  /* Shared post-processing: totals check, missing fields, confidence. */
  function finalize(r, text) {
    r.chargesTotal = r2(r.charges.reduce(function (s, c) { return s + c.amount; }, 0));
    if (r.total == null && r.amount != null) {
      r.total = r2(r.amount + (r.direction === 'out' ? r.chargesTotal : -r.chargesTotal));
      r.totalDerived = r.chargesTotal !== 0;
    }
    if (r.amount != null && r.total != null && r.charges.length && r.direction === 'out') {
      if (Math.abs(r.amount + r.chargesTotal - r.total) > 0.011) r.issues.push('Principal + charges (' + r2(r.amount + r.chargesTotal) + ') does not equal the stated total (' + r.total + ').');
    }
    if (r.amount == null && r.total != null && r.charges.length) {
      // Do NOT fill the principal in. Offer the arithmetic as a suggestion only.
      r.principalSuggestion = r2(r.total - r.chargesTotal);
      r.issues.push('Principal amount is not in the message. Total minus charges would be ' + r.principalSuggestion.toFixed(2) + ' — confirm before using.');
    }
    if (!r.categoryHint) r.categoryHint = categoryHint(text);
    if (r.charges.length && !r.categoryHint && r.direction === 'out') r.categoryHint = null;

    var need = ['amount', 'direction', 'date', 'reference', 'balanceAfter'];
    need.forEach(function (k) { if (r[k] == null) r.missing.push(k); });
    if (!r.account.number && !r.account.last4) r.missing.push('account');
    if (!r.counterparty.name && !r.counterparty.id) r.missing.push('counterparty');

    var score = 0;
    if (r.amount != null) score += 0.3;
    if (r.direction) score += 0.15;
    if (r.date) score += 0.1;
    if (r.reference) score += 0.1;
    if (r.balanceAfter != null) score += 0.1;
    if (r.account.number || r.account.last4) score += 0.1;
    if (r.counterparty.name || r.counterparty.id) score += 0.1;
    if (r.template && r.template.indexOf('generic') < 0) score += 0.05;
    if (r.issues.length) score -= 0.15;
    r.confidence = Math.max(0, Math.min(1, r2(score)));
    return r;
  }

  /* ---------------------------------------------------------------- telebirr */
  var telebirr = {
    id: 'telebirr', name: 'telebirr',
    detect: function (t) {
      return /tele ?birr|ethio ?telecom|E-Money/i.test(t) || (/transaction number/i.test(t) && /current\b[^.]{0,40}balance is ETB/i.test(t) && !/debit transaction|credited with|account 1\*/i.test(t));
    },
    parse: function (t) {
      var r = blank('telebirr', 'telebirr'), m;
      r.reference = first(t, /transaction number(?: is)?\s+([A-Z0-9]{6,14})/i);
      r.balanceAfter = num(first(t, new RegExp('current\\b[^.]{0,40}?balance is\\s*(?:ETB\\s*)?' + AMT, 'i')));
      var dt = findDateTime(t);
      if (dt) { r.date = dt.date; r.time = dt.time; r.dateSource = 'message'; }
      r.account.holder = clean(first(t, /^\s*Dear\s+(.+?)(?:\s*[.,\n]|\s+(?:you|your)\b)/i));

      // Incoming: "You have received 8,000.00 by transaction number X on D from SRC to your telebirr Account N - NAME."
      m = new RegExp('received\\s+(?:ETB\\s*)?' + AMT + '[\\s\\S]*?\\bfrom\\s+(.+?)\\s+to your tele ?birr Account\\s+(\\d+)\\s*-\\s*(.+?)\\.\\s', 'i').exec(t + ' ');
      if (m) {
        r.template = 'telebirr.received_to_account';
        r.direction = 'in'; r.amount = num(m[1]);
        setSource(r, m[2]);
        r.account.number = m[3]; r.account.last4 = m[3].slice(-4); r.account.holder = clean(m[4]);
      }
      // Refund: "As per your request for a refund, you have received amount of ETB 440.00 from Some Shop Plc -50001 on 05/12/26 14:57."
      if (!r.template) {
        m = new RegExp('received\\s+(?:an?\\s+)?amount of\\s+(?:ETB\\s*)?' + AMT + '\\s+from\\s+(.+?)\\s*-\\s*(\\d{3,})\\s+on\\b', 'i').exec(t);
        if (m) {
          r.template = 'telebirr.refund_received'; r.direction = 'in'; r.amount = num(m[1]); r.type = /refund/i.test(t) ? 'refund' : null;
          r.counterparty = { name: titleCase(clean(m[2])), id: m[3], phone: null, account: null, kind: 'merchant' };
          r.details.merchantId = m[3];
        }
      }
      // Incoming from a person: "You have received ETB 500.00 from Abebe Kebede(2519****1234) on ..."
      if (!r.template) {
        m = new RegExp('received\\s+(?:ETB\\s*)?' + AMT + '\\s+(?:ETB\\s*)?from\\s+(.+?)\\s*(?:\\(([0-9*]{6,})\\))?\\s+on\\b', 'i').exec(t);
        if (m) { r.template = 'telebirr.received_from'; r.direction = 'in'; r.amount = num(m[1]); setSource(r, m[2]); if (m[3]) r.counterparty.phone = m[3]; }
      }
      // Merchant / fuel purchase: "You have paid ETB 7,361.00 for fuel purchased from 500001 - NAME for plate number 3AB123 on ..."
      if (!r.template) {
        m = new RegExp('paid\\s+(?:ETB\\s*)?' + AMT + '\\s+for\\s+(.+?)\\s+purchased from\\s+(\\d+)\\s*-\\s*(.+?)(?:\\s+for plate number\\s+([A-Z0-9-]+))?\\s+on\\b', 'i').exec(t);
        if (m) {
          r.template = 'telebirr.merchant_purchase';
          r.direction = 'out'; r.amount = num(m[1]);
          r.details.goods = clean(m[2]);
          r.counterparty = { name: titleCase(clean(m[4])), id: m[3], phone: null, account: null, kind: 'merchant' };
          r.details.merchantId = m[3];
          if (m[5]) r.details.plate = m[5];
          r.description = 'Paid for ' + r.details.goods + (m[5] ? ' (plate ' + m[5] + ')' : '');
          r.categoryHint = categoryHint(r.details.goods + (m[5] ? ' plate number' : ''));
        }
      }
      // Merchant payment: "You have paid ETB 500.00 for service fee payment to 50001 - Some Shop Plc on ..."
      //                   "You have paid ETB 769.99 for Service Fee from 500002 - SOME TRADING PLC on ..."
      if (!r.template) {
        m = new RegExp('paid\\s+(?:ETB\\s*)?' + AMT + '\\s+for\\s+(.+?)\\s+(?:to|from)\\s+(\\d{3,})\\s*-\\s*(.+?)\\s+on\\b', 'i').exec(t);
        if (m) {
          r.template = 'telebirr.merchant_payment';
          r.direction = 'out'; r.amount = num(m[1]);
          r.details.goods = clean(m[2]); r.details.merchantId = m[3];
          r.counterparty = { name: titleCase(clean(m[4])), id: m[3], phone: null, account: null, kind: 'merchant' };
          r.description = 'Paid for ' + r.details.goods;
          r.categoryHint = categoryHint(r.details.goods);
        }
      }
      // Package / airtime: "You have paid ETB 2,000.00 for package Monthly 30GB purchase made for 900000000 on ..."
      if (!r.template) {
        m = new RegExp('paid\\s+(?:ETB\\s*)?' + AMT + '\\s+for\\s+(package|air ?time)\\b(.*?)\\s+(?:purchase\\s+)?(?:made\\s+)?for\\s+(\\d{6,})\\s+on\\b', 'i').exec(t);
        if (m) {
          r.template = 'telebirr.package_purchase';
          r.direction = 'out'; r.amount = num(m[1]);
          r.details.goods = clean(m[2] + m[3]); r.details.forNumber = m[4];
          r.counterparty = { name: 'Ethio telecom', id: null, phone: null, account: null, kind: 'merchant' };
          r.description = 'Mobile ' + clean(m[2]).toLowerCase() + ' purchase';
          r.categoryHint = 'Utilities';
        }
      }
      // Generic payment / transfer out: "You have paid ETB X to NAME" / "You have transferred ETB X to NAME (2519...)"
      if (!r.template) {
        m = new RegExp('(paid|transferred|sent)\\s+(?:ETB\\s*)?' + AMT + '\\s+(?:ETB\\s*)?to\\s+(.+?)\\s*(?:\\(([0-9*]{6,})\\))?\\s+(?:on|for|with|account)\\b', 'i').exec(t);
        if (m) {
          r.template = 'telebirr.' + m[1].toLowerCase() + '_to';
          r.direction = 'out'; r.amount = num(m[2]);
          var inst = matchInstitution(m[3]);
          r.counterparty = { name: inst ? inst.name : titleCase(clean(m[3])), id: null, phone: m[4] || null, account: null, kind: inst ? 'institution' : 'person' };
        }
      }
      // Last resort: just find an amount and a direction word.
      if (!r.template) {
        r.template = 'telebirr.generic';
        m = new RegExp('(received|paid|transferred|sent|withdraw\\w*|deposit\\w*)\\s+(?:ETB\\s*)?' + AMT, 'i').exec(t);
        if (m) { r.amount = num(m[2]); r.direction = /received|deposit/i.test(m[1]) ? 'in' : 'out'; }
        r.issues.push('Unrecognised telebirr message layout — please check the extracted fields.');
      }

      var fee = num(first(t, new RegExp('service (?:fee|charge)\\s*(?:is|of)?\\s*(?:ETB\\s*)?' + AMT, 'i')));
      addCharge(r, 'service_charge', 'Service fee', fee);
      var vat = new RegExp('(?:(\\d+)%\\s*)?VAT\\s*(?:\\((\\d+)%\\))?[^0-9]{0,40}?(?:is|of)\\s*(?:ETB\\s*)?' + AMT, 'i').exec(t);
      if (vat) addCharge(r, 'vat', 'VAT', num(vat[3]), vat[1] ? +vat[1] : vat[2] ? +vat[2] : null);
      if (/refund/i.test(t)) r.type = 'refund';
      if (/revers/i.test(t)) r.type = 'reversal';
      return finalize(r, t);
    }
  };

  /* Sets the counterparty of an incoming payment. If the named source is a
   * bank/wallet, it is an intermediary: the person who funded it is unknown. */
  function setSource(r, raw) {
    var s = clean(raw);
    var inst = matchInstitution(s);
    if (inst) {
      r.intermediary = inst;
      r.originalSenderKnown = false;
      r.counterparty = { name: inst.name, id: null, phone: null, account: null, kind: 'institution' };
    } else {
      r.counterparty = { name: titleCase(s), id: null, phone: null, account: null, kind: 'person' };
    }
  }

  /* --------------------------------------------------------------------- CBE */
  var cbe = {
    id: 'cbe', name: 'Commercial Bank of Ethiopia',
    detect: function (t) {
      return /commercial bank of ethiopia|\bCBE\b/i.test(t) && !/to your tele ?birr/i.test(t) ||
        /(debit|credit) transaction of ETB|has been (credited|debited) with ETB|Disaster Recovery|account 1\*+\d{3,4}/i.test(t);
    },
    parse: function (t) {
      var r = blank('cbe', 'Commercial Bank of Ethiopia'), m;
      r.account.holder = clean(first(t, /^\s*Dear\s+(.+?)(?:\s*[.,\n]|\s+(?:you|your)\b)/i));
      // Messages can name two accounts ("from account 1***1111 (Sender) to your
      // account 1***5555"). Yours is the one after "your", or the "from" account
      // when you transferred out; the other one belongs to the counterparty.
      var ACC = '([0-9][0-9*xX]{3,})';
      var acct = first(t, new RegExp('\\byour\\s+account\\s*(?:no\\.?|number)?\\s*' + ACC, 'i'));
      if (!acct && /\b(transferred|sent|paid)\b/i.test(t)) acct = first(t, new RegExp('\\bfrom\\s+account\\s*' + ACC, 'i'));
      if (!acct) acct = first(t, new RegExp('\\baccount\\s*(?:no\\.?|number)?\\s*' + ACC, 'i'));
      if (acct) { r.account.number = acct; var d = acct.replace(/[^0-9]/g, ''); r.account.last4 = d.length >= 4 ? d.slice(-4) : null; }
      var other = new RegExp('\\b(from|to)\\s+account\\s*' + ACC + '\\s*\\(([^)]{2,80})\\)', 'i').exec(t);
      if (other && other[2] !== acct) r.details.counterpartyAccount = other[2];

      var isDebit = /\bdebit(?:ed)?\b|transfer(?:r?ed)?\s+(?:ETB|[0-9])|withdraw/i.test(t);
      var isCredit = /\bcredit(?:ed)?\b|deposited|received/i.test(t) && !/debit/i.test(t);
      r.direction = isDebit ? 'out' : isCredit ? 'in' : null;

      m = new RegExp('(?:debit|credit) transaction of\\s*(?:ETB\\s*)?' + AMT, 'i').exec(t) ||
          new RegExp('has been (?:debited|credited) with\\s*(?:ETB\\s*)?' + AMT, 'i').exec(t) ||
          new RegExp('(?:transfer(?:r?ed)?|sent|deposited|received)\\s+(?:ETB\\s*)?' + AMT, 'i').exec(t);
      r.amount = m ? num(m[1]) : null;
      r.template = /debit transaction of/i.test(t) ? 'cbe.debit_transaction' :
        /credit transaction of/i.test(t) ? 'cbe.credit_transaction' :
        /has been (debited|credited)/i.test(t) ? 'cbe.account_debited_credited' :
        /have received ETB[\s\S]*from account/i.test(t) ? 'cbe.received_from_account' :
        /transferred ETB[\s\S]*from account/i.test(t) ? 'cbe.transferred_to_account' :
        /transfer/i.test(t) ? 'cbe.transfer' : 'cbe.generic';

      addCharge(r, 'service_charge', 'Service charge', num(first(t, new RegExp('(?:Service charge|S\\.?\\s?charge)\\s*(?:of)?\\s*(?:ETB\\s*)?' + AMT, 'i'))));
      m = new RegExp('VAT\\s*\\(?(\\d+(?:\\.\\d+)?)?%?\\)?\\s*(?:of)?\\s*(?:ETB\\s*)?' + AMT, 'i').exec(t);
      if (m) addCharge(r, 'vat', 'VAT', num(m[2]), m[1] ? +m[1] : null);
      m = new RegExp('Disaster (?:Recovery|Risk)[^0-9(]*\\(?(\\d+(?:\\.\\d+)?)?%?\\)?\\s*(?:of)?\\s*(?:ETB\\s*)?' + AMT, 'i').exec(t);
      if (m) addCharge(r, 'disaster_recovery', 'Disaster Recovery', num(m[2]), m[1] ? +m[1] : null);

      r.total = num(first(t, new RegExp('total(?: debit| amount)?\\s*(?:of)?\\s*(?:ETB\\s*)?' + AMT, 'i')));
      r.balanceAfter = num(first(t, new RegExp('(?:current|available) balance (?:is|of)?\\s*(?:ETB\\s*)?' + AMT, 'i')));
      r.reference = first(t, /\b(FT[A-Z0-9]{8,})\b/) || first(t, /(?:Ref(?:erence)?\.?\s*(?:No\.?|number)?\s*[:#]?\s*|id=)([A-Z0-9]{8,})/i);
      if (!r.reference) r.reference = first(t, /mbrec[ei]{2}pt\.cbe\.com\.et\/([A-Za-z0-9-]{8,})/i);

      var dt = findDateTime(t);
      if (dt) { r.date = dt.date; r.time = dt.time; r.dateSource = 'message'; }

      var NAME = '([A-Z][A-Za-z\'.]+(?:\\s+[A-Z][A-Za-z\'.]+){1,4})';
      if (other && other[3]) {
        // The counterparty's name is given in brackets after their account.
        setCounter(r, other[3]);
        r.counterparty.account = other[2];
      } else if (r.direction === 'out') {
        m = new RegExp('\\bto\\s+' + NAME, '').exec(t.replace(/to your account/ig, ''));
        if (m) setCounter(r, m[1]);
      } else if (r.direction === 'in') {
        m = new RegExp('\\bfrom\\s+' + NAME, '').exec(t);
        if (m) setCounter(r, m[1]);
      }
      if (/revers/i.test(t)) r.type = 'reversal';
      if (/refund/i.test(t)) r.type = 'refund';
      return finalize(r, t);
    }
  };
  function setCounter(r, raw) {
    var s = clean(raw).replace(/\s+(on|with|has|at|from|is)$/i, '');
    var inst = matchInstitution(s);
    r.counterparty = { name: inst ? inst.name : titleCase(s), id: null, phone: null, account: null, kind: inst ? 'institution' : 'person' };
    if (inst && r.direction === 'in') { r.intermediary = inst; r.originalSenderKnown = false; }
  }

  /* ----------------------------------------------------------------- generic */
  var generic = {
    id: 'unknown', name: 'Unknown provider',
    detect: function () { return true; },
    parse: function (t) {
      var r = blank('unknown', 'Unknown provider');
      r.template = 'generic';
      var m = new RegExp('(credited|received|deposited|debited|paid|sent|transferred|withdrawn|purchase)[^0-9]{0,30}?(?:ETB|Birr|USD|EUR|GBP|\\$)?\\s*' + AMT, 'i').exec(t);
      if (m) { r.amount = num(m[2]); r.direction = /credited|received|deposited/i.test(m[1]) ? 'in' : 'out'; }
      var cur = first(t, /\b(ETB|USD|EUR|GBP|KES)\b/);
      if (cur) r.currency = cur.toUpperCase();
      r.balanceAfter = num(first(t, new RegExp('balance[^0-9]{0,20}' + AMT, 'i')));
      var dt = findDateTime(t);
      if (dt) { r.date = dt.date; r.time = dt.time; r.dateSource = 'message'; }
      r.issues.push('Provider not recognised. Fields were guessed from keywords — please review.');
      return finalize(r, t);
    }
  };

  var PROVIDERS = [cbe, telebirr];

  function detectProvider(text) {
    // telebirr receipts that mention CBE as the source must go to telebirr.
    if (/to your tele ?birr account|tele ?birr|ethio ?telecom|E-Money Account/i.test(text)) return telebirr;
    for (var i = 0; i < PROVIDERS.length; i++) if (PROVIDERS[i].detect(text)) return PROVIDERS[i];
    return generic;
  }

  /* Main entry. `receivedAt` (ISO) is used ONLY to fill the date when the
   * message itself has none, and that is recorded in dateSource. */
  function parseMessage(text, opts) {
    opts = opts || {};
    var t = String(text || '').replace(/ /g, ' ').replace(/[ \t]+/g, ' ').trim();
    var p = detectProvider(t);
    var r = p.parse(t);
    if (!r.date && opts.receivedAt) {
      // A timestamp written with its own UTC offset (e.g. the iPhone's
      // "2026-12-02T21:23:30+03:00") is used as the local wall-clock time,
      // so the result is the same in the browser and on the UTC server.
      var lit = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2})?)(?:\.\d+)?\s*([+-]\d{2}(?::?\d{2})?|Z)?$/.exec(String(opts.receivedAt).trim());
      var d = new Date(opts.receivedAt);
      if (lit && (!lit[3] || lit[3] === 'Z')) lit = null;
      if (lit || !isNaN(d)) {
        r.date = lit ? lit[1] : d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
        r.time = lit ? normTime(lit[2]) : pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
        r.dateSource = 'received';
        r.missing = r.missing.filter(function (k) { return k !== 'date'; });
        r.confidence = Math.min(1, Math.round((r.confidence + 0.1) * 100) / 100);
      }
    }
    if (!r.type) r.type = r.direction === 'in' ? 'income' : r.direction === 'out' ? 'expense' : 'unknown';
    if (r.originalSenderKnown === false) r.issues.push('Funds came through ' + r.intermediary.name + '; the original sender is not in the message.');
    return r;
  }

  /* Splits a block containing several pasted/appended messages. */
  function splitMessages(block) {
    var s = String(block || '').replace(/\r/g, '');
    var parts = s.split(/\n\s*(?:-{3,}|={3,}|#{3,})\s*\n|\n\s*\n+/);
    return parts.map(function (x) { return x.trim(); }).filter(function (x) { return x.length > 20; });
  }

  /* Stable short hash (FNV-1a) for idempotency keys. */
  function hash(s) {
    var h = 0x811c9dc5;
    for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = (h * 0x01000193) >>> 0; }
    return h.toString(36);
  }
  function normalizeForHash(t) { return String(t || '').replace(/\s+/g, ' ').trim().toLowerCase(); }

  var api = {
    parseMessage: parseMessage, splitMessages: splitMessages, hash: hash, normalizeForHash: normalizeForHash,
    matchInstitution: matchInstitution, categoryHint: categoryHint, PROVIDERS: PROVIDERS, findDateTime: findDateTime
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.FTParser = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
