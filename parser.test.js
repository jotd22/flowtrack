// Parser tests against the real messages supplied in the FLOWTRACK brief.
// Run: node test.js
const P = require('../parser.js');
let fails = 0, passes = 0;
function eq(label, a, b) {
  const ok = JSON.stringify(a) === JSON.stringify(b);
  if (ok) passes++; else { fails++; console.log('FAIL', label, '\n  got     ', JSON.stringify(a), '\n  expected', JSON.stringify(b)); }
}

// 1. telebirr incoming
let r = P.parseMessage('You have received 8,000.00 by transaction number DL1A2B3C4D on 2026-12-02 21:23:27 from Commercial Bank of Ethiopia to your telebirr Account 251900000000 - Abebe Kebede Alemu. Your current balance is ETB 8,680.96.');
eq('tb-in provider', r.provider, 'telebirr');
eq('tb-in direction', r.direction, 'in');
eq('tb-in amount', r.amount, 8000);
eq('tb-in ref', r.reference, 'DL1A2B3C4D');
eq('tb-in date', [r.date, r.time], ['2026-12-02', '21:23:27']);
eq('tb-in source', r.counterparty.name, 'Commercial Bank of Ethiopia');
eq('tb-in intermediary', [r.counterparty.kind, r.originalSenderKnown], ['institution', false]);
eq('tb-in account', r.account.number, '251900000000');
eq('tb-in holder', r.account.holder, 'Abebe Kebede Alemu');
eq('tb-in balance', r.balanceAfter, 8680.96);
eq('tb-in total', r.total, 8000);

// 2. telebirr outgoing fuel
r = P.parseMessage('Dear Abebe. You have paid ETB 7,361.00 for fuel purchased from 500001 - SELAM TESFAYE BEKELE for plate number 3AB123 on 02/12/2026 21:27:07. Your transaction number is DL5E6F7G8H. Your current balance is ETB 1,319.96.');
eq('tb-out provider', r.provider, 'telebirr');
eq('tb-out direction', r.direction, 'out');
eq('tb-out amount', r.amount, 7361);
eq('tb-out category', r.categoryHint, 'Fuel');
eq('tb-out merchant id', r.counterparty.id, '500001');
eq('tb-out recipient', r.counterparty.name, 'Selam Tesfaye Bekele');
eq('tb-out plate', r.details.plate, '3AB123');
eq('tb-out date', [r.date, r.time], ['2026-12-02', '21:27:07']);
eq('tb-out ref', r.reference, 'DL5E6F7G8H');
eq('tb-out balance', r.balanceAfter, 1319.96);

// 3. CBE debit with charges
r = P.parseMessage('Dear Abebe Kebede Alemu. A debit transaction of ETB 8,000.00 has occurred on your account 1********1234. Service charge of ETB 10.00 and VAT (15%) of ETB 1.50 and Disaster Recovery (5%) of 0.50 with total of ETB 8,012.00. Your current balance is ETB 51,918.99.', { receivedAt: '2026-12-02T21:23:30+03:00' });
eq('cbe provider', r.provider, 'cbe');
eq('cbe direction', r.direction, 'out');
eq('cbe principal', r.amount, 8000);
eq('cbe last4', r.account.last4, '1234');
eq('cbe charges', r.charges.map(c => [c.type, c.amount]), [['service_charge', 10], ['vat', 1.5], ['disaster_recovery', 0.5]]);
eq('cbe charges total', r.chargesTotal, 12);
eq('cbe total', r.total, 8012);
eq('cbe balance', r.balanceAfter, 51918.99);
eq('cbe no inconsistency', r.issues.filter(i => /does not equal/.test(i)).length, 0);
eq('cbe date from receipt time', r.dateSource, 'received');
eq('cbe holder', r.account.holder, 'Abebe Kebede Alemu');

// 4. CBE incomplete (amount obscured in the screenshot; reconstructed WITHOUT the hidden fields)
r = P.parseMessage('Dear Abebe Kebede Alemu. A debit transaction to Meron Haile Girma has occurred on your account. Service charge of ETB 10.00 and VAT (15%) of ETB 1.50 and Disaster Recovery (5%) of 0.50 with total of ETB 920.61. Your current balance is ETB 59,930.99.');
eq('cbe-inc provider', r.provider, 'cbe');
eq('cbe-inc amount NOT invented', r.amount, null);
eq('cbe-inc total', r.total, 920.61);
eq('cbe-inc recipient', r.counterparty.name, 'Meron Haile Girma');
eq('cbe-inc balance', r.balanceAfter, 59930.99);
eq('cbe-inc suggestion only', r.principalSuggestion, 908.61);
eq('cbe-inc missing', ['amount', 'reference', 'account'].every(k => r.missing.includes(k)), true);

// balance chain: 59,930.99 - 8,012.00 = 51,918.99
eq('cbe balance chain', Math.round((59930.99 - 8012) * 100) / 100, 51918.99);
// telebirr chain: 8,680.96 - 7,361.00 = 1,319.96
eq('tb balance chain', Math.round((8680.96 - 7361) * 100) / 100, 1319.96);

// 5. splitting several messages
eq('split', P.splitMessages('msg one is long enough to count here\n\nmsg two is long enough to count here\n---\nmsg three is long enough to count').length, 3);

// 6. idempotency key stable
eq('hash stable', P.hash(P.normalizeForHash(' A  b ')), P.hash(P.normalizeForHash('a b')));

// 7. offset timestamps keep the sender's local wall-clock time (server runs in UTC)
r = P.parseMessage('Dear Abebe Kebede Alemu. A debit transaction of ETB 100.00 has occurred on your account 1********1234. Your current balance is ETB 900.00.', { receivedAt: '2026-12-02T23:40:05+03:00' });
eq('offset wall clock', [r.date, r.time, r.dateSource], ['2026-12-02', '23:40:05', 'received']);
r = P.parseMessage('Dear Abebe Kebede Alemu. A debit transaction of ETB 100.00 has occurred on your account 1********1234. Your current balance is ETB 900.00.', { receivedAt: '2026-12-02 23:40:05+03' });
eq('pg style offset', [r.date, r.time], ['2026-12-02', '23:40:05']);
console.log(`\n${passes} passed, ${fails} failed`);
process.exit(fails ? 1 : 0);
