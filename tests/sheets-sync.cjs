const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const vm = require('node:vm');
const key = 'b'.repeat(64);
const endpoint = 'https://script.google.com/macros/s/TEST_ONLY/exec';
const archiveId = 'synthetic-sheet-fixture-42';
const archiveUrl = 'https://docs.google.com/spreadsheets/d/'+archiveId+'/edit#gid=745610';
const grid = [['Месяц','Дата','Счётчик','Показание','Предыдущее','Ед.','Примечание','Код','Квартира','ID записи']];
const summaryGrid = [['ID периода','Месяц','Квартира','Валюта','Итого','Коммуналка','К переводу','Счётчики','Начисления']];
const requests = [];
const allowed = new Set(['index.html','sw.js','version.json','manifest.webmanifest','icons/icon-192.png','icons/icon-512.png','icons/apple-touch-icon.png']);
let baseline = true, dropAck = false, noNet = false, pauseTrigger = true;
let dir = require('node:path').resolve(__dirname,'..');
const srv = http.createServer((req,res)=>{
  const file = new URL(req.url,'http://localhost').pathname.split('/moya-kommunalka/')[1] || 'index.html';
  if (!allowed.has(file)) return res.writeHead(404).end();
  const type = file.endsWith('.js') ? 'application/javascript' : file.endsWith('.png') ? 'image/png' : file.endsWith('.html') ? 'text/html' : 'application/json';
  const root = baseline ? dir + '/../kommun-sheets-private' : dir;
  res.writeHead(200,{'Content-Type':type,'Cache-Control':'no-store'}).end(fs.readFileSync(root+'/'+file));
});
function sheetFor(grid) { return {
  capacity:1000, getSheetId(){return 745610;}, getMaxRows(){return this.capacity;}, insertRowsAfter(_,n){this.capacity+=n;},
  getLastRow(){return grid.length;},
  getRange(r,c,n=1,m=1){
    if (r==='J1') return {getValue:()=>grid[0][9]};
    if (r==='A1') return {getValue:()=>grid[0][0]};
    return {
      getValues:()=>Array.from({length:n},(_,i)=>grid[r+i-1].slice(c-1,c-1+m)),
      setNumberFormat(){},
      setValues(values){values.forEach((row,i)=>{
        const target=grid[r+i-1]??(grid[r+i-1]=Array(10).fill(''));
        row.forEach((v,j)=>target[c+j-1]=typeof v==='string' ? v.replace(/^'/,'') : v);
      });}
    };
  },autoResizeRows(){}
}; }
const dataSheet=sheetFor(grid),summarySheet=sheetFor(summaryGrid);
const props = new Map([['ARCHIVE_KEY',key]]);
const sandbox = {
  ContentService:{MimeType:{JSON:'json'},createTextOutput:s=>({setMimeType:()=>s})},
  PropertiesService:{getScriptProperties:()=>({getProperty:n=>props.get(n)||null,getProperties:()=>Object.fromEntries(props),setProperty:(k,v)=>props.set(k,v),setProperties:o=>Object.entries(o).forEach(([k,v])=>props.set(k,v)),deleteProperty:k=>props.delete(k)})},
  LockService:{getScriptLock:()=>({tryLock:()=>true,hasLock:()=>true,releaseLock(){}})},
  SpreadsheetApp:{getActiveSpreadsheet:()=>({getId:()=>archiveId,getSheetByName:(name)=>{assert.ok(['Показания','Сводка','По месяцам'].includes(name));return name==='Показания'?dataSheet:summarySheet;}}),flush(){}}
};
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(dir+'/google-sheets/Code.gs','utf8'),sandbox);
const serverResponse = raw => sandbox.doPost({postData:{contents:raw}});
assert.equal(JSON.parse(serverResponse(JSON.stringify({v:3,op:'link'}))).code,'DENIED');
sandbox.flushArchive();
assert.equal(JSON.parse(serverResponse(JSON.stringify({v:3,key,op:'link'}))).archiveUrl,archiveUrl);
assert.equal(JSON.parse(serverResponse(JSON.stringify({v:1,key:'c'.repeat(64),rows:[]}))).code,'DENIED');

(async ()=>{
  await new Promise(r=>srv.listen(0,'127.0.0.1',r));
  const b=await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE});
  try {
    const c=await b.newContext({viewport:{width:360,height:800},serviceWorkers:'block',timezoneId:'Europe/Kyiv'});
    await c.route(endpoint,async r=>{
      if(noNet) return r.abort();
      const raw=r.request().postData();
      requests.push(JSON.parse(raw));
      if (!pauseTrigger) sandbox.flushArchive();
      const response=serverResponse(raw);
      if(dropAck && JSON.parse(raw).op==='put'){sandbox.flushArchive();return r.abort();}
      await r.fulfill({contentType:'application/json',headers:{'Access-Control-Allow-Origin':'*'},body:response});
    });
    const p=await c.newPage(), errors=[];
    p.on('pageerror',x=>errors.push(x.message));
    await p.addInitScript(()=>{const timer=window.setTimeout.bind(window);window.setTimeout=(fn,ms,...args)=>timer(fn,ms===12000?100:ms,...args);});
    const address='http://127.0.0.1:'+srv.address().port+'/moya-kommunalka/';
    await p.goto(address);
    await p.waitForSelector('#ob-apt-name');
    await p.evaluate(async()=>{
      appState.onboardingCompleted=true;
      appState.settings.apartmentName='PRIVATE_ADDRESS';
      appState.settings.landladyCard='PRIVATE_CARD';
      appState.settings.billingStartDay=20;
      appState.settings.rentAmount=5000;
      appState.settings.deductTenantExpenses=true;
      appState.settings.customMeters=[{id:'custom_fixture',enabled:true,name:'Доп. счётчик',unit:'м³'}];
      appState.settings.customRecurringServices=[{id:'in',enabled:true,name:'Интернет',amount:250},{id:'bad',enabled:false,name:'Не подключено',amount:165}];
      appState.currentPeriod.extraItems=[{title:'Домофон',amount:19.20,photoId:'PRIVATE_EXTRA'}];
      appState.currentPeriod.tenantExpenses=[{title:'PRIVATE_EXPENSE',amount:50,photoId:'PRIVATE_RECEIPT'}];
      Object.assign(appState.currentPeriod.meters.hotWater,{prev:100,curr:900,date:'2026-12-25'});
      appState.currentPeriod.monthKey='2026-12';
      Object.assign(appState.currentPeriod.meters.gas,{prev:9,curr:10.125,date:'2027-01-07',photoId:'PRIVATE_PHOTO',history:[{prev:9,curr:10.125,date:'2027-01-07'},{prev:7,curr:9,date:'2026-12-05'}]});
      Object.assign(appState.currentPeriod.meters.elecDay,{prev:0,curr:0,date:'2026-12-24'});
      Object.assign(appState.currentPeriod.meters.elecNight,{prev:12,curr:18,date:'2026-12-24'});
      Object.assign(appState.currentPeriod.meters.sewage,{mode:'manual',manualVolume:42});
      appState.currentPeriod.meters.custom_fixture={prev:1,curr:2,date:'2026-12-26',customMeta:{name:'Доп. счётчик',unit:'м³'}};
      await dbPut('history',{id:'fixture_nov',propertyId:'prop_default',monthKey:'2026-11',billingStartDay:20,meters:{gas:{prev:7,curr:9,date:'2026-12-05'}},summary:{grandTotal:321.09},currency:'€'});
      await saveState();
      closeModal();
    });
    baseline=false; await p.reload();
    await p.waitForFunction(()=>sheetArchiveReady && APP_VERSION==='1.4.3');
    await p.evaluate(()=>switchTab('settings'));
    await p.getByRole('button',{name:'Подключить Google Таблицу'}).click();
    await p.locator('#mk-sheets-code').fill('MK1.TEST_ONLY.'+key);
    await p.getByRole('button',{name:'Подключить и перенести историю'}).click();
    await p.getByText('Данные приняты в очередь Google.',{exact:false}).waitFor();
    assert.equal(grid.length,1);
    assert.equal(summaryGrid.length,1);
    pauseTrigger=false;
    await p.locator('#mk-sheets-status').getByText('Таблица подтвердила перенос: 5 записей.').waitFor();
    const link = p.getByRole('link',{name:'Открыть таблицу',exact:false});
    assert.equal(await link.getAttribute('href'),archiveUrl);
    assert.equal(await link.getAttribute('target'),'_blank');
    await c.route(archiveUrl.split('#')[0],route=>route.fulfill({contentType:'text/plain',body:'test monthly archive'}));
    const popupPromise=p.waitForEvent('popup');
    await link.click();
    const opened=await popupPromise;
    await opened.waitForURL(archiveUrl);
    await opened.close();
    const retry=await p.getByRole('button',{name:'Повторить перенос'}).boundingBox();
    const off=await p.getByRole('button',{name:'Отключить',exact:true}).boundingBox();
    assert.ok(off.x-(retry.x+retry.width)>=12 || off.y-(retry.y+retry.height)>=8);
    assert.equal(await p.evaluate(()=>sheetArchiveUrl('javascript:alert(1)')),'');
    assert.equal(await p.evaluate(()=>sheetArchiveUrl('https://docs.google.com.attacker.example/spreadsheets/d/synthetic-sheet-fixture-42/edit#gid=745610')),'');
    await p.evaluate(()=>{const old=sheetArchiveConfig();delete old.sheetUrl;localStorage.setItem(SHEET_ARCHIVE_CONFIG,JSON.stringify(old));});
    await p.reload();
    await p.waitForFunction(()=>sheetArchiveReady);
    await p.evaluate(()=>switchTab('settings'));
    await link.waitFor();
    assert.equal(await link.getAttribute('href'),archiveUrl);
    assert.deepEqual(grid.slice(1).map(r=>r[3]).sort((a,b)=>a-b),[0,2,9,10.125,18]);
    assert.equal(grid.find(r=>r[3]===10.125)[0],'2026-12');
    assert.ok(!JSON.stringify(requests).includes('PRIVATE_'));
    const dec=summaryGrid.find(r=>r[1]==='2026-12'), nov=summaryGrid.find(r=>r[1]==='2026-11');
    assert.deepEqual(dec.slice(3,7),['₴',5956.4,956.4,5906.4]);
    assert.deepEqual(nov.slice(3,7),['€',321.09,'','']);
    assert.match(dec[7],/Свет · День: 0/);
    assert.doesNotMatch(dec[7]+dec[8],/Горячая|Не подключено|Свет:|900/);
    assert.match(dec[8],/Интернет: 250,00 ₴/);
    assert.match(dec[8],/Домофон: 19,20 ₴/);
    assert.match(dec[8],/Водоотведение \(42 м³\)/);
    assert.doesNotMatch(dec[7],/Водоотведение/);
    await p.getByRole('button',{name:'Повторить перенос'}).click();
    await p.waitForFunction(()=>!sheetArchiveBusy && !localStorage.getItem(SHEET_ARCHIVE_PENDING));
    assert.equal(grid.length,6);
    dropAck=true;
    await p.evaluate(async()=>{
      Object.assign(appState.currentPeriod.meters.gas,{curr:10.375});
      await saveState();
    });
    await p.getByText('Запись в таблицу не подтверждена.',{exact:false}).waitFor();
    assert.equal(grid.length,6);
    assert.equal(grid.find(r=>r[7]==='gas' && r[0]==='2026-12')[3],10.375);
    dropAck=false;
    await p.getByRole('button',{name:'Повторить перенос'}).click();
    await p.getByText('Таблица подтвердила перенос: 5 записей.').waitFor();
    noNet=true;
    await p.evaluate(async()=>{
      Object.assign(appState.currentPeriod.meters.coldWater,{prev:22,curr:23.75,date:'2026-12-25'});
      await saveState();
    });
    await p.getByText('Запись в таблицу не подтверждена.',{exact:false}).waitFor();
    assert.equal(grid.length,6);
    noNet=false;
    await p.reload();
    await p.waitForFunction(()=>sheetArchiveMessage.startsWith('Таблица подтвердила перенос: 6'));
    assert.equal(grid.find(r=>r[7]==='coldWater')[3],23.75);
    assert.equal(grid.length,7);
    assert.ok([...props].every(([k])=>!k.startsWith('p:')&&!k.startsWith('q:')));
    assert.deepEqual(errors,[]);
    console.log('PASS: v1.4.2 → v1.4.3, first import 5 rows; zero/day/night/custom; month boundary; private fields excluded; no duplicate after manual retry or lost ACK; saved value uploads after restart; invalid key rejected; no success before scoped trigger write; enabled-only lines, internet, archived currency, utilities/total/transfer verified; authenticated archive link opens separately, preserves old connection and separates buttons.');
  } finally { await b.close(); srv.close(); }
})().catch(e=>{console.error(e);srv.close();process.exitCode=1;});
