// End-to-end engine test: ingest the real messages and check the ledger.
const Core = require('../core.js');
function MemStore() { const m = new Map(); return { get: k => m.get(k) && JSON.parse(JSON.stringify(m.get(k))), list: p => [...m.keys()].filter(k => k.startsWith(p)).map(k => JSON.parse(JSON.stringify(m.get(k)))), put: (k, v) => m.set(k, JSON.parse(JSON.stringify(v))), del: k => m.delete(k), size: () => m.size }; }
let fails = 0, passes = 0;
const eq = (l, a, b) => { const ok = JSON.stringify(a) === JSON.stringify(b); ok ? passes++ : (fails++, console.log('FAIL', l, '\n  got', JSON.stringify(a), '\n  exp', JSON.stringify(b))); };

const st = MemStore();
const core = new Core(st, { now: () => new Date('2026-12-02T22:00:00+03:00') });

const CBE_PREV = 'Dear Abebe Kebede Alemu. A debit transaction to Meron Haile Girma has occurred on your account 1********1234. Service charge of ETB 10.00 and VAT (15%) of ETB 1.50 and Disaster Recovery (5%) of 0.50 with total of ETB 920.61. Your current balance is ETB 59,930.99.';
const CBE = 'Dear Abebe Kebede Alemu. A debit transaction of ETB 8,000.00 has occurred on your account 1********1234. Service charge of ETB 10.00 and VAT (15%) of ETB 1.50 and Disaster Recovery (5%) of 0.50 with total of ETB 8,012.00. Your current balance is ETB 51,918.99.';
const TB_IN = 'You have received 8,000.00 by transaction number DL1A2B3C4D on 2026-12-02 21:23:27 from Commercial Bank of Ethiopia to your telebirr Account 251900000000 - Abebe Kebede Alemu. Your current balance is ETB 8,680.96.';
const TB_OUT = 'Dear Abebe. You have paid ETB 7,361.00 for fuel purchased from 500001 - SELAM TESFAYE BEKELE for plate number 3AB123 on 02/12/2026 21:27:07. Your transaction number is DL5E6F7G8H. Your current balance is ETB 1,319.96.';

// Shortcut-style inbox file
const inbox = `@@ 2026-12-02T20:10:00+03:00\n${CBE_PREV}\n---\n@@ 2026-12-02T21:23:29+03:00\n${CBE}\n---\n@@ 2026-12-02T21:23:30+03:00\n${TB_IN}\n---\n@@ 2026-12-02T21:27:09+03:00\n${TB_OUT}\n---\n`;
let res = core.ingestBlock(inbox, 'shortcut');
eq('added 4', res.added.length, 4);
eq('2 accounts', core.accounts().length, 2);

// re-import the same file: everything is a duplicate
res = core.ingestBlock(inbox, 'shortcut');
eq('reimport duplicates', [res.added.length, res.duplicates.length], [0, 4]);

const txs = core.txs();
const cbe = txs.find(t => t.amount === 8000 && t.provider === 'cbe');
const tin = txs.find(t => t.reference === 'DL1A2B3C4D');
const fuel = txs.find(t => t.reference === 'DL5E6F7G8H');
const prev = txs.find(t => t.total === 920.61);

eq('fuel auto-categorised', fuel.category, 'Fuel');
eq('fuel confirmed', fuel.status, 'confirmed');
eq('prev incomplete in review', core.needsReview(prev), true);
eq('prev amount not invented', prev.amount, null);

// Accounts not yet confirmed as owned -> transfer is suggested, not auto-linked
const reasons = core.reviewReasons(tin).map(r => r.code);
eq('transfer suggested', reasons.includes('transfer'), true);
eq('suggested match is CBE debit', core.reviewReasons(tin).find(r => r.code === 'transfer').candidate.id, cbe.id);

// Before linking, 8000 would count as income AND expense
let s = core.summarize(core.txs()).ETB;
eq('pre-link income', s.income, 8000);

core.linkTransfer(tin.id, cbe.id, true);
s = core.summarize(core.txs()).ETB;
eq('post-link income excludes transfer', s.income, 0);
eq('post-link expense principal = fuel only', s.expensePrincipal, 7361);
eq('charges counted once (12 + 12)', s.charges, 24);
eq('expenses', s.expenses, 7385);
eq('transfer recorded', core.transfers()[0].principal, 8000);
eq('transfer fees', core.transfers()[0].fees, 12);
eq('total debited', core.transfers()[0].totalDebited, 8012);
eq('accounts owned', core.accounts().map(a => a.owned), [true, true]);

// Balances
const acCbe = core.accounts().find(a => a.provider === 'cbe'), acTb = core.accounts().find(a => a.provider === 'telebirr');
eq('cbe reported', core.accountBalance(acCbe).reported, 51918.99);
eq('cbe calculated', core.accountBalance(acCbe).calculated, 51918.99);
eq('tb reported', core.accountBalance(acTb).reported, 1319.96);
eq('tb calculated', core.accountBalance(acTb).calculated, 1319.96);
eq('cbe chain ok', core.balanceChain(acCbe.id).length, 0);
eq('tb chain ok', core.balanceChain(acTb.id).length, 0);

// Learning from corrections
const r = core.ingest('Dear Abebe. You have paid ETB 1,000.00 for fuel purchased from 500001 - SELAM TESFAYE BEKELE for plate number 3AB123 on 03/12/2026 08:00:00. Your transaction number is DL999TEST1. Your current balance is ETB 319.96.', { method: 'paste' });
eq('same merchant -> same contact', core.tx(r.txId).contactKey, fuel.contactKey);
core.setCategory(fuel.id, 'Transportation', true);
const r2 = core.ingest('Dear Abebe. You have paid ETB 500.00 for goods purchased from 500001 - SELAM TESFAYE BEKELE on 03/12/2026 09:00:00. Your transaction number is DL999TEST2. Your current balance is ETB -180.04.', { method: 'paste' });
eq('learned rule wins over keyword', core.tx(r2.txId).category, 'Transportation');

// Assistant
eq('ask fuel', /Fuel/.test(core.ask('How much did I spend on fuel?').text), true);
eq('ask rahel', /paid 8,861.00 ETB/.test(core.ask('How much did I pay to Selam?').text), true);
eq('ask charges', /24.00 ETB/.test(core.ask('How much did I spend on bank charges?').text), true);
eq('ask who sent 8000', core.ask('Who sent me 8,000 birr?').ids.length, 1);
eq('ask transfers', core.ask('Show all my internal transfers').ids.length, 1);
eq('ask unknown declines', /did not understand/.test(core.ask('what is the meaning of life').text), true);

// Backup round-trip
const dump = core.exportAll();
const st2 = MemStore(); const c2 = new Core(st2);
c2.importAll(JSON.parse(JSON.stringify(dump)));
eq('restore tx count', c2.txs().length, core.txs().length);

console.log(`\n${passes} passed, ${fails} failed`);
process.exit(fails ? 1 : 0);
