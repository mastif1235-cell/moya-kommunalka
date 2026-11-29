/**
 * Набор автотестов «Моя коммуналка».
 * Запуск локально:  npm install playwright && npx playwright install chromium && node tests/run.cjs
 * В CI: .github/workflows/tests.yml запускает этот же файл.
 * Тесты запускают приложение в Chromium и проверяют расчёты, закрытие месяца,
 * восстановление копий, защиту от XSS, валидацию и доступность интерфейса.
 */
const { chromium } = require('playwright');
const fs = require('fs');
const http = require('http');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PORT = 8099;
const BASE = `http://127.0.0.1:${PORT}`;
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const sleep = ms => new Promise(r => setTimeout(r, ms));

const server = http.createServer((req, res) => {
  let file = req.url.split('?')[0];
  if (file === '/' || file === '') file = '/index.html';
  const fullPath = path.join(ROOT, file);
  fs.readFile(fullPath, (err, data) => {
    if (err) { res.writeHead(404); res.end('not found'); return; }
    const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.json': 'application/json' };
    res.writeHead(200, { 'Content-Type': types[path.extname(fullPath)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(data);
  });
});

const results = [];
let pageErrors = [];
async function open(browser) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  const page = await ctx.newPage();
  pageErrors = [];
  page.on('pageerror', e => pageErrors.push(String(e).slice(0, 200)));
  await page.goto(BASE);
  await page.waitForSelector('#ob-apt-name', { timeout: 15000 });
  return { ctx, page };
}
async function seed(page, opts = {}) {
  return page.evaluate(o => {
    appState.onboardingCompleted = true;
    closeModal();
    appState.settings.rentAmount = 12000;
    appState.settings.currency = '₴';
    Object.assign(appState.currentPeriod.meters.gas, { prev: 100, curr: 110, date: '2026-11-21', photoId: null });
    appState.currentPeriod.paidStatus.rent = o.rentPaid === true;
    return saveState().then(() => { renderApp(); return true; });
  }, opts);
}
async function check(name, fn) {
  try {
    const details = await fn();
    results.push({ name, ok: true, details, errors: pageErrors.slice() });
    console.log('PASS', name);
  } catch (e) {
    results.push({ name, ok: false, error: String(e && e.message || e).slice(0, 300), errors: pageErrors.slice() });
    console.log('FAIL', name, '-', String(e && e.message || e).slice(0, 160));
  }
}
function expect(cond, message) { if (!cond) throw new Error(message); }

(async () => {
  await new Promise(r => server.listen(PORT, '127.0.0.1', r));
  const browser = await chromium.launch();

  await check('smoke: пять вкладок рендерятся без ошибок страницы', async () => {
    const { ctx, page } = await open(browser);
    await seed(page);
    for (const tab of ['home', 'meters', 'history', 'stats', 'settings']) {
      await page.evaluate(t => switchTab(t), tab);
      await sleep(250);
      const len = await page.evaluate(() => document.getElementById('main-content').innerText.length);
      expect(len > 100, 'экран пуст для ' + tab);
    }
    expect(pageErrors.length === 0, 'page errors: ' + pageErrors.join('; '));
    await ctx.close();
    return '5 вкладок, ошибок нет';
  });

  await check('расчёты: тарифы, замена счётчика, расчётный период 20→19', async () => {
    const { ctx, page } = await open(browser);
    await seed(page);
    const out = await page.evaluate(() => {
      const calc = calculateCurrentSummary();
      return {
        gas: calc.gasCost, rent: calc.rentCost, grand: calc.grandTotal,
        replace: calcMeterUsage({ prev: 1000, curr: 10, replaced: true, oldFinal: 1020 }),
        period: getBillingPeriodInfo(new Date(2026, 1, 10), 20)
      };
    });
    expect(Math.abs(out.gas - 79.6) < 0.01, 'газ ' + out.gas);
    expect(out.rent === 12000, 'аренда');
    expect(out.replace === 30, 'замена ' + out.replace);
    expect(out.period.monthKey === '2026-01' && out.period.endISO === '2026-02-19', 'период ' + JSON.stringify(out.period));
    await ctx.close();
    return `газ=${out.gas}, замена=${out.replace}`;
  });

  await check('валидация: "oops" не превращается в ноль, поле подсвечено', async () => {
    const { ctx, page } = await open(browser);
    await seed(page);
    const out = await page.evaluate(async () => {
      openMeterInputModal('gas');
      document.getElementById('mi-prev').value = '100';
      document.getElementById('mi-curr').value = 'oops';
      await saveMeterInput('gas');
      const gas = appState.currentPeriod.meters.gas;
      const res = { kept: gas.curr === 110, marked: document.getElementById('mi-curr').classList.contains('input-error') };
      document.getElementById('mi-curr').value = '150,75';
      await saveMeterInput('gas');
      res.decimal = appState.currentPeriod.meters.gas.curr === 150.75;
      closeModal();
      return res;
    });
    expect(out.kept && out.marked && out.decimal, JSON.stringify(out));
    await ctx.close();
    return 'отклонено, подсветка, запятая = 150.75';
  });

  await check('закрытие месяца: атомарный откат, допсчётчики, paid:false', async () => {
    const { ctx, page } = await open(browser);
    await seed(page, { rentPaid: false });
    const out = await page.evaluate(async () => {
      appState.settings.customMeters = [{ id: 'custom_test', name: 'Тест', icon: '📟', unit: 'м³', enabled: true, initialPrev: 100 }];
      appState.currentPeriod.meters.custom_test = { prev: 100, curr: 120, date: '2026-11-20', photoId: null, history: [], customMeta: { name: 'Тест', icon: '📟', unit: 'м³' } };
      await saveState();
      const real = saveStateWithHistory;
      saveStateWithHistory = () => Promise.reject(new Error('boom'));
      await confirmCloseMonth();
      saveStateWithHistory = real;
      const rollback = {
        key: appState.currentPeriod.monthKey === '2026-11',
        gas: appState.currentPeriod.meters.gas.curr === 110,
        custom: appState.currentPeriod.meters.custom_test.curr === 120,
        historyEmpty: (await dbGetAll('history')).length === 0
      };
      await confirmCloseMonth();
      const hist = await dbGetAll('history');
      return {
        rollback,
        newKey: appState.currentPeriod.monthKey === '2026-12',
        customCarry: appState.currentPeriod.meters.custom_test.prev === 120 && appState.currentPeriod.meters.custom_test.curr === null,
        snap: hist[0].meters.custom_test.prev === 100 && hist[0].meters.custom_test.curr === 120,
        paidFalse: hist[0].paid === false && hist[0].paidStatus.rent === false,
        currency: hist[0].currency === '₴'
      };
    });
    expect(Object.values(out.rollback).every(Boolean), 'откат: ' + JSON.stringify(out.rollback));
    expect(out.newKey && out.customCarry && out.snap && out.paidFalse && out.currency, JSON.stringify(out));
    await ctx.close();
    return 'откат, перенос 120→prev, снимок, paid:false';
  });

  await check('архив: возврат оставляет копию, счётчики сохраняются, повторное закрытие не дублирует', async () => {
    const { ctx, page } = await open(browser);
    await seed(page);
    const out = await page.evaluate(async () => {
      appState.settings.customMeters = [{ id: 'custom_a', name: 'Существующий', icon: '📟', unit: 'м³', enabled: true, initialPrev: 1 }];
      appState.currentPeriod.meters.custom_a = { prev: 100, curr: 110, date: '2026-11-20', photoId: null, history: [], customMeta: { name: 'Существующий', icon: '📟', unit: 'м³' } };
      await saveState();
      await confirmCloseMonth();
      let hist = await dbGetAll('history');
      const archiveId = hist[0].id;
      appState.settings.customMeters.push({ id: 'custom_late', name: 'Позже', icon: '📟', unit: 'м³', enabled: true, initialPrev: 42 });
      appState.currentPeriod.meters.custom_late = { prev: 42, curr: null, date: '', photoId: null, history: [], customMeta: { name: 'Позже', icon: '📟', unit: 'м³' } };
      await saveState();
      await restoreArchivedMonth(archiveId);
      await new Promise(r => setTimeout(r, 150));
      document.getElementById('confirm-ok-btn').click();
      await new Promise(r => setTimeout(r, 600));
      const restored = {
        key: appState.currentPeriod.monthKey === '2026-11',
        archiveKept: !!(await dbGet('history', archiveId)),
        existing: appState.currentPeriod.meters.custom_a && appState.currentPeriod.meters.custom_a.prev === 100,
        late: appState.currentPeriod.meters.custom_late && appState.currentPeriod.meters.custom_late.prev === 42
      };
      await confirmCloseMonth();
      hist = await dbGetAll('history');
      return { restored, noDup: hist.length === 1 && hist[0].id === archiveId };
    });
    expect(Object.values(out.restored).every(Boolean), 'возврат: ' + JSON.stringify(out.restored));
    expect(out.noDup, 'дубликат истории после повторного закрытия');
    await ctx.close();
    return 'архив остался, счётчики на месте, history=1';
  });

  await check('история: битая запись без summary не ломает экран', async () => {
    const { ctx, page } = await open(browser);
    await seed(page);
    const out = await page.evaluate(async () => {
      await dbPut('history', { id: 'hist_bad', propertyId: rootState.activePropertyId, monthKey: '2026-08', label: 'Август 2026', paid: false, meters: {}, extraItems: [], tenantExpenses: [] });
      await dbPut('history', { id: 'hist_good', propertyId: rootState.activePropertyId, monthKey: '2026-09', label: 'Сентябрь 2026', paid: true, meters: {}, extraItems: [], tenantExpenses: [], summary: { utilitiesTotal: 100, grandTotal: 12100, rentCost: 12000 } });
      switchTab('history');
      await new Promise(r => setTimeout(r, 500));
      const list = document.getElementById('main-content').innerText;
      openHistoryDetails('hist_bad');
      await new Promise(r => setTimeout(r, 300));
      const details = document.getElementById('modal-body').innerText;
      closeModal();
      return { list: list.includes('Август 2026') && list.includes('Сентябрь 2026') && list.includes('Нет сводки'), details: details.includes('нет сохранённой сводки') };
    });
    expect(out.list && out.details, JSON.stringify(out));
    expect(pageErrors.length === 0, 'page errors: ' + pageErrors.join('; '));
    await ctx.close();
    return 'список и детали работают';
  });

  await check('квартиры: удаление чистит архив и фото, последнюю удалить нельзя', async () => {
    const { ctx, page } = await open(browser);
    await seed(page);
    const out = await page.evaluate(async (png) => {
      const A = rootState.activePropertyId;
      rootState.properties.prop_b = JSON.parse(JSON.stringify(appState));
      rootState.properties.prop_b.id = 'prop_b';
      await saveState();
      await dbPut('photos', { id: 'photo_b', dataUrl: png, label: 'b' });
      await dbPut('history', { id: 'hist_b1', propertyId: 'prop_b', monthKey: '2026-09', label: 'Сентябрь 2026', paid: false, paidStatus: {}, currency: '₴', meters: { gas: { prev: 1, curr: 2, photoId: 'photo_b', history: [] } }, extraItems: [], tenantExpenses: [], summary: {} });
      confirmDeleteProperty('prop_b');
      document.getElementById('confirm-ok-btn').click();
      await new Promise(r => setTimeout(r, 700));
      const cleaned = (await dbGetAll('history')).every(h => h.id !== 'hist_b1') && (await dbGetAll('photos')).every(x => x.id !== 'photo_b');
      confirmDeleteProperty(A);
      await new Promise(r => setTimeout(r, 300));
      return {
        cleaned,
        blockedToast: document.getElementById('toast').textContent.includes('Нельзя удалить'),
        noConfirm: document.getElementById('confirm-backdrop').classList.contains('hidden'),
        alive: !!appState && Object.keys(rootState.properties).length === 1
      };
    }, PNG);
    expect(Object.values(out).every(Boolean), JSON.stringify(out));
    await ctx.close();
    return 'чистка + защита последней квартиры';
  });

  await check('восстановление: полная замена, битые файлы отклоняются', async () => {
    const { ctx, page } = await open(browser);
    await seed(page);
    const out = await page.evaluate(async (png) => {
      await dbPut('history', { id: 'hist_old', propertyId: rootState.activePropertyId, monthKey: '2026-10', label: 'Старый', paid: false, paidStatus: {}, currency: '₴', meters: {}, extraItems: [], tenantExpenses: [], summary: {} });
      await dbPut('photos', { id: 'photo_old', dataUrl: png, label: 'old' });
      const propB = JSON.parse(JSON.stringify(appState));
      propB.id = 'prop_b';
      propB.currentPeriod.meters.gas = { prev: 5, curr: 6, date: '2026-11-01', photoId: 'photo_b', history: [] };
      const backup = { rootState: { id: 'app_root', schemaVersion: 3, activePropertyId: 'prop_b', properties: { prop_b: propB } }, history: [], photos: [{ id: 'photo_b', dataUrl: png, label: 'b' }] };
      await handleRestoreFile({ target: { files: [new File([JSON.stringify(backup)], 'bk.json', { type: 'application/json' })] } });
      const replaced = (await dbGetAll('history')).map(h => h.id).join() === '' && (await dbGetAll('photos')).map(x => x.id).join() === 'photo_b' && rootState.activePropertyId === 'prop_b';
      await handleRestoreFile({ target: { files: [new File([JSON.stringify({ foo: 1 })], 'bad.json', { type: 'application/json' })] } });
      const rejected = document.getElementById('toast').textContent.includes('Восстановление отменено');
      return { replaced, rejected };
    }, PNG);
    expect(out.replaced && out.rejected, JSON.stringify(out));
    await ctx.close();
    return 'замена полная, отказ безопасный';
  });

  await check('XSS: имя квартиры не исполняет код, история экранирована', async () => {
    const { ctx, page } = await open(browser);
    await seed(page);
    const out = await page.evaluate(async () => {
      const evil = '<img src=x onerror="window.__xss=(window.__xss||0)+1">';
      const clone = JSON.parse(JSON.stringify(appState));
      clone.id = 'prop_evil';
      clone.settings.apartmentName = evil;
      rootState.properties[clone.id] = clone;
      await dbPut('history', { id: 'hist_evil', propertyId: rootState.activePropertyId, monthKey: '2026-10', label: evil, paid: false, paidStatus: {}, currency: '₴', meters: {}, extraItems: [], tenantExpenses: [], summary: { utilitiesTotal: 1, grandTotal: 2, rentCost: 0 } });
      renderApp();
      openPropertySwitcherModal();
      await new Promise(r => setTimeout(r, 200));
      document.getElementById('modal-backdrop').classList.add('hidden');
      switchTab('history');
      await new Promise(r => setTimeout(r, 400));
      return { fired: window.__xss || 0, escaped: document.body.innerHTML.includes('&lt;img') };
    });
    expect(out.fired === 0 && out.escaped, JSON.stringify(out));
    await ctx.close();
    return 'код не исполнился';
  });

  await check('валюта архива: старые суммы показаны в валюте архива', async () => {
    const { ctx, page } = await open(browser);
    await seed(page);
    const out = await page.evaluate(async () => {
      await dbPut('history', { id: 'hist_usd', propertyId: rootState.activePropertyId, monthKey: '2026-10', label: 'Октябрь 2026', paid: false, paidStatus: {}, currency: '$', summary: { utilitiesTotal: 1000, grandTotal: 12000, rentCost: 11000 }, enabledServices: { rent: true }, meters: {}, tariffs: {}, extraItems: [], tenantExpenses: [], recurringServices: [] });
      switchTab('history');
      await new Promise(r => setTimeout(r, 400));
      const norm = t => t.replace(/\u00a0/g, ' ');
      const list = norm(document.body.innerText).includes('12 000,00 $');
      openHistoryDetails('hist_usd');
      await new Promise(r => setTimeout(r, 300));
      const detailsText = norm(document.getElementById('modal-body').innerText);
      return { list, details: detailsText.includes('12 000,00 $'), notHrn: !detailsText.includes('12 000,00 ₴') };
    });
    expect(out.list && out.details && out.notHrn, JSON.stringify(out));
    await ctx.close();
    return '$ при текущей ₴';
  });

  await check('фото: срок хранения по каждой квартире отдельно', async () => {
    const { ctx, page } = await open(browser);
    await seed(page);
    const out = await page.evaluate(async (png) => {
      const A = rootState.activePropertyId;
      const B = 'prop_b';
      rootState.properties[B] = JSON.parse(JSON.stringify(appState));
      rootState.properties[B].id = B;
      rootState.properties[B].settings.photoRetentionMonths = 12;
      appState.settings.photoRetentionMonths = 1;
      await saveState();
      const hist = (mk, propId, photoId) => ({ id: 'hist_' + propId + '_' + mk, propertyId: propId, monthKey: mk, label: mk, paid: false, paidStatus: {}, currency: '₴', meters: { gas: { prev: 1, curr: 2, photoId, history: [] } }, extraItems: [], tenantExpenses: [], summary: {} });
      for (const id of ['photo_a1', 'photo_a2', 'photo_a3', 'photo_b1', 'photo_b2']) await dbPut('photos', { id, dataUrl: png, label: id });
      await dbPut('history', hist('2026-11', A, 'photo_a1'));
      await dbPut('history', hist('2026-10', A, 'photo_a2'));
      await dbPut('history', hist('2026-09', A, 'photo_a3'));
      await dbPut('history', hist('2026-09', B, 'photo_b1'));
      await dbPut('history', hist('2025-10', B, 'photo_b2'));
      await cleanupOrphanedPhotos();
      return (await dbGetAll('photos')).map(x => x.id).sort().join(',');
    }, PNG);
    expect(out === 'photo_a1,photo_a2,photo_b1', out);
    await ctx.close();
    return out;
  });

  await check('расчётный день: подтверждение переименования, отмена ничего не меняет', async () => {
    const { ctx, page } = await open(browser);
    await seed(page);
    const out = await page.evaluate(async () => {
      appState.currentPeriod.monthKey = '2026-12';
      appState.currentPeriod.label = 'Декабрь 2026';
      Object.assign(appState.currentPeriod.meters.gas, { prev: 100, curr: 110, date: '2026-12-01', photoId: null });
      await saveState();
      await updateSetting('billingStartDay', 28);
      await new Promise(r => setTimeout(r, 200));
      const shown = !document.getElementById('confirm-backdrop').classList.contains('hidden');
      document.querySelector('#confirm-backdrop button[onclick="closeConfirmModal()"]').click();
      await new Promise(r => setTimeout(r, 200));
      return { shown, cancel: appState.currentPeriod.monthKey === '2026-12' && appState.settings.billingStartDay === 1 };
    });
    expect(out.shown && out.cancel, JSON.stringify(out));
    await ctx.close();
    return 'диалог показан, отмена безопасна';
  });

  await check('.ics: файл напоминания содержит правило повтора', async () => {
    const { ctx, page } = await open(browser);
    await seed(page);
    const dl = page.waitForEvent('download', { timeout: 10000 });
    await page.evaluate(() => exportReminderIcs());
    const download = await dl;
    const file = '/tmp/mk-test-reminder.ics';
    await download.saveAs(file);
    const text = fs.readFileSync(file, 'utf8');
    expect(text.includes('BEGIN:VCALENDAR') && text.includes('RRULE:FREQ=MONTHLY;BYMONTHDAY=') && text.includes('SUMMARY:Подать показания'), text.slice(0, 120));
    await ctx.close();
    return 'VEVENT + RRULE на месте';
  });

  await check('центр данных: копия запоминается, карточка хранилища заполняется', async () => {
    const { ctx, page } = await open(browser);
    await seed(page);
    const dl = page.waitForEvent('download', { timeout: 10000 });
    await page.evaluate(() => exportFullBackup());
    await (await dl).saveAs('/tmp/mk-test-backup.json');
    expect(JSON.parse(fs.readFileSync('/tmp/mk-test-backup.json', 'utf8')).rootState, 'бэкап без rootState');
    const out = await page.evaluate(async () => {
      switchTab('settings');
      await new Promise(r => setTimeout(r, 500));
      const card = document.getElementById('mk-storage-info');
      return { lastBackup: !!localStorage.getItem('MK_LAST_BACKUP'), card: card ? card.innerText : '', persistRequested: typeof navigator.storage !== 'undefined' };
    });
    expect(out.lastBackup && out.card.includes('Последняя копия'), JSON.stringify(out));
    await ctx.close();
    return 'метка копии + карточка';
  });

  await check('экспорт HTML: jsPDF сохраняется в выгруженном файле', async () => {
    const { ctx, page } = await open(browser);
    await seed(page);
    const dl = page.waitForEvent('download', { timeout: 15000 });
    await page.evaluate(() => exportAppHtmlFile());
    await (await dl).saveAs('/tmp/mk-test-export.html');
    const html = fs.readFileSync('/tmp/mk-test-export.html', 'utf8');
    expect(html.includes('__bidiEngine__'), 'jsPDF отсутствует в экспорте');
    const ctx2 = await browser.newContext();
    const p2 = await ctx2.newPage();
    await p2.goto('file:///tmp/mk-test-export.html');
    await p2.waitForTimeout(1000);
    const has = await p2.evaluate(() => !!window.jspdf);
    await ctx2.close();
    expect(has, 'window.jspdf недоступен');
    await ctx.close();
    return 'библиотека на месте';
  });

  await check('версия: version.json совпадает с APP_VERSION и видна в настройках', async () => {
    const { ctx, page } = await open(browser);
    const serverVersion = await page.evaluate(async () => (await fetch('version.json', { cache: 'no-store' })).json());
    const appVersion = await page.evaluate(() => String(APP_VERSION));
    expect(String(serverVersion.version) === appVersion, 'version.json=' + serverVersion.version + ' vs APP_VERSION=' + appVersion);
    await seed(page);
    await page.evaluate(() => switchTab('settings'));
    await sleep(500);
    const out = await page.evaluate(v => ({
      shown: document.getElementById('main-content').innerText.includes('v' + v),
      status: document.getElementById('mk-version-status').innerText
    }), appVersion);
    expect(out.shown, 'версия не видна в настройках');
    expect(out.status.includes('последняя версия'), 'статус: ' + out.status);
    await ctx.close();
    return 'v' + appVersion + ' на месте, статус: последняя версия';
  });

  await check('доступность: все onclick-элементы — кнопки или role="button" с клавиатурой', async () => {
    const { ctx, page } = await open(browser);
    await seed(page);
    const out = await page.evaluate(() => {
      const bad = Array.from(document.querySelectorAll('div[onclick]')).filter(div => div.getAttribute('role') !== 'button');
      const historyCard = document.querySelector('#main-content button');
      return { badDivs: bad.length, historyCardIsButton: !!historyCard };
    });
    expect(out.badDivs === 0, 'неоформленных div[onclick]: ' + out.badDivs);
    await ctx.close();
    return JSON.stringify(out);
  });

  await browser.close();
  server.close();

  const failed = results.filter(r => !r.ok);
  const summary = {
    total: results.length,
    passed: results.length - failed.length,
    failed: failed.length,
    pageErrorsTotal: results.reduce((sum, r) => sum + (r.errors ? r.errors.length : 0), 0),
    results
  };
  fs.writeFileSync(path.join(ROOT, 'tests', 'last-run.json'), JSON.stringify(summary, null, 2));
  console.log(`\nИтого: ${summary.passed}/${summary.total} прошло, ошибок страницы: ${summary.pageErrorsTotal}`);
  process.exit(failed.length ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(2); });
