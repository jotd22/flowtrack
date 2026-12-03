const { JSDOM } = require('jsdom');
const fs = require('fs');
const html = fs.readFileSync(__dirname + '/../dist/claude-artifact.html', 'utf8');
const dom = new JSDOM(html, { runScripts: 'dangerously', url: 'https://example.test/#dashboard', pretendToBeVisual: true });
const w = dom.window, d = w.document;
w.ResizeObserver = class { observe() {} }; w.scrollTo = () => {};
const wait = ms => new Promise(r => setTimeout(r, ms));
const MSGS = [
 'Dear Abebe Kebede Alemu. A debit transaction of ETB 8,000.00 has occurred on your account 1********1234. Service charge of ETB 10.00 and VAT (15%) of ETB 1.50 and Disaster Recovery (5%) of 0.50 with total of ETB 8,012.00. Your current balance is ETB 51,918.99.',
 'You have received 8,000.00 by transaction number DL1A2B3C4D on 2026-12-02 21:23:27 from Commercial Bank of Ethiopia to your telebirr Account 251900000000 - Abebe Kebede Alemu. Your current balance is ETB 8,680.96.',
 'Dear Abebe. You have paid ETB 7,361.00 for fuel purchased from 500001 - SELAM TESFAYE BEKELE for plate number 3AB123 on 02/12/2026 21:27:07. Your transaction number is DL5E6F7G8H. Your current balance is ETB 1,319.96.'];
(async () => {
  const errs = [];
  w.addEventListener('error', e => errs.push(e.message));
  await wait(300);
  console.log('dashboard empty:', /Start with one SMS/.test(d.querySelector('#main').textContent));
  w.location.hash = '#add'; await wait(100);
  for (const m of MSGS) {
    const box = d.querySelector('#smsBox'); box.focus(); box.value = m;
    box.dispatchEvent(new w.Event('paste', { bubbles: true })); await wait(80);
    console.log('toast:', d.querySelector('#toast').textContent);
  }
  const docs = JSON.parse(w.localStorage.getItem('flowtrack.docs') || '{}');
  console.log('saved docs:', Object.keys(docs).filter(k => k.startsWith('tx_')).length, 'tx');
  for (const r of ['dashboard','review','transactions','accounts','income','expenses','categories','contacts','reports','assistant','alerts','collection','prefs','more']) {
    w.location.hash = '#' + r; await wait(60);
    const t = d.querySelector('#main').textContent;
    if (/Something went wrong/.test(t)) console.log('ERROR on', r, t.slice(0, 300));
  }
  w.location.hash = '#review'; await wait(60);
  const link = d.querySelector('[data-act=link]');
  console.log('transfer suggestion shown:', !!link);
  link && link.click(); await wait(60);
  console.log('toast:', d.querySelector('#toast').textContent);
  w.location.hash = '#dashboard'; await wait(60);
  console.log('hero:', d.querySelector('.hero .big').textContent.trim(), '| kpis:', [...d.querySelectorAll('.kpi b')].map(b => b.textContent).join(' / '));
  // open a tx detail
  d.querySelector('[data-act=open]').click(); await wait(30);
  console.log('sheet open:', d.querySelector('#sheet').classList.contains('open'), d.querySelector('#panel h2').textContent);
  // assistant
  w.location.hash = '#assistant'; await wait(60);
  d.querySelector('#askIn').value = 'How much did I spend on fuel?';
  d.querySelector('#askForm').dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true })); await wait(60);
  console.log('answer:', d.querySelector('.ans').textContent);
  w.location.hash = '#accounts'; await wait(60);
  console.log('accounts:', [...d.querySelectorAll('#main .card h2')].map(x => x.textContent).join(', '));
  console.log('review count:', d.querySelectorAll('#main .card .tag.rv').length);
  console.log('errors:', errs);
})();
