/** @OnlyCurrentDoc */
// The HTTP function only queues authenticated writes. The clock trigger uses
// the spreadsheet this project is bound to, never a file supplied by a caller.
function doPost(e) {
  const answer = body => ContentService.createTextOutput(JSON.stringify(body)).setMimeType(ContentService.MimeType.JSON);
  const raw = e?.postData?.contents;
  if (typeof raw !== 'string' || raw.length > 75000) return answer({ok:false,code:'INVALID'});
  let b;
  try { b = JSON.parse(raw); } catch (_) { return answer({ok:false,code:'INVALID'}); }
  const props=PropertiesService.getScriptProperties();
  if (!archiveKeyMatches_(b?.key,props.getProperty('ARCHIVE_KEY'))) return answer({ok:false,code:'DENIED'});
  // Return only the owner-bound Google link, and only after validating the key.
  if (b.v===3 && b.op==='link') return answer({ok:true,archiveUrl:props.getProperty('ARCHIVE_BOOK_LINK') || ''});
  if (b.v!==3 || !Array.isArray(b.ids) || !b.ids.length || b.ids.length>40 ||
      !b.ids.every(id=>typeof id==='string' && /^[a-f0-9-]{36}:[0-9]{1,2}$/.test(id))) return answer({ok:false,code:'INVALID'});
  const lock=LockService.getScriptLock();
  try {
    if (!lock.tryLock(4000)) return answer({ok:false,code:'BUSY'});
    if (b.op==='put') {
      if (b.ids.length!==1 || !Array.isArray(b.rows) || b.rows.length>150 || !b.rows.every(archiveRowValid_) ||
          !Array.isArray(b.periods) || b.periods.length>3 || !b.periods.every(archivePeriodValid_)) return answer({ok:false,code:'INVALID'});
      const id=b.ids[0];
      if (!props.getProperty('q:'+id) && !props.getProperty('a:'+id)) {
        const j=JSON.stringify({rows:b.rows,periods:b.periods});
        const existing=props.getProperties();
        if (Object.keys(existing).filter(k=>k.startsWith('q:')).length>=24 ||
            Object.entries(existing).reduce((n,[k,v])=>n+k.length+v.length,0)+j.length>105000) return answer({ok:false,code:'QUEUE_FULL'});
        const chunks={};
        let n=0;
        for (let i=0;i<j.length;i+=1800) chunks['p:'+id+':'+n++]=j.slice(i,i+1800);
        // Keep UTF-16 surrogate pairs inside a single Google property value.
        for (let i=0;i<n-1;i++) {
          const key='p:'+id+':'+i, next='p:'+id+':'+(i+1);
          const v=chunks[key]; const last=v.charCodeAt(v.length-1);
          if (last>=0xd800&&last<=0xdbff) {chunks[key]=v.slice(0,-1);chunks[next]=v.slice(-1)+chunks[next];}
        }
        props.setProperties(chunks);
        props.setProperty('q:'+id,JSON.stringify({n,at:Date.now()}));
      }
    } else if (b.op!=='status') return answer({ok:false,code:'INVALID'});
    return answer({ok:true,jobs:b.ids.map(id=>{
      const result=props.getProperty('a:'+id);
      return result ? {id,...JSON.parse(result)} : {id,state:props.getProperty('q:'+id)?'queued':'missing'};
    })});
  } catch (_) { return answer({ok:false,code:'WRITE'}); }
  finally { if (lock.hasLock()) lock.releaseLock(); }
}

// Set up a once-per-minute time-driven trigger for this function in the
// Apps Script UI. This method is available in the bound trigger, not doPost.
function flushArchive() {
  const props=PropertiesService.getScriptProperties();
  const lock=LockService.getScriptLock();
  if (!lock.tryLock(5000)) return;
  try {
    const all=props.getProperties();
    const now=Date.now();
    if (!all.ARCHIVE_BOOK_LINK) {
      const active=SpreadsheetApp.getActiveSpreadsheet();
      const summary=active?.getSheetByName('По месяцам');
      if (summary) props.setProperty('ARCHIVE_BOOK_LINK','https://docs.google.com/spreadsheets/d/'+active.getId()+'/edit#gid='+summary.getSheetId());
    }
    if (!Object.keys(all).some(k=>k.startsWith('q:') || k.startsWith('a:'))) return;
    for (const [k,v] of Object.entries(all)) if (k.startsWith('a:') && now-JSON.parse(v).at>3*86400000) props.deleteProperty(k);
    const jobs=Object.keys(all).filter(k=>k.startsWith('q:')).sort((a,b)=>JSON.parse(all[a]).at-JSON.parse(all[b]).at).slice(0,6);
    if (!jobs.length) return;
    const book=SpreadsheetApp.getActiveSpreadsheet();
    if (!book) throw new Error('No bound spreadsheet');
    const sheet=book.getSheetByName('Показания'), ledger=book.getSheetByName('Сводка'), monthly=book.getSheetByName('По месяцам');
    if (!sheet||!ledger||!monthly||sheet.getRange('J1').getValue()!=='ID записи'||ledger.getRange('A1').getValue()!=='ID периода') {
      throw new Error('Archive layout unavailable');
    }
    for (const k of jobs) {
      const id=k.slice(2), meta=JSON.parse(all[k]);
      const chunkKeys=Array.from({length:meta.n},(_,i)=>'p:'+id+':'+i);
      if (all['a:'+id] || now-meta.at>7*86400000) {
        props.deleteProperty(k); chunkKeys.forEach(x=>props.deleteProperty(x));continue;
      }
      if (chunkKeys.some(x=>typeof all[x]!=='string')) {
        props.deleteProperty(k); chunkKeys.forEach(x=>props.deleteProperty(x));continue;
      }
      const j=JSON.parse(chunkKeys.map(x=>all[x]).join(''));
      if (j.rows.length) archiveWriteReadings_(sheet,j.rows);
      if (j.periods.length&&archiveWritePeriods_(ledger,j.periods)) {
        const count=ledger.getLastRow()-1;
        const plannedRows=4+ledger.getRange(2,8,count,2).getValues().reduce((total,lines)=>
          total+3+lines.reduce((n,line)=>n+(line?String(line).split('\n').length:0),0),0);
        if (monthly.getMaxRows()<plannedRows) monthly.insertRowsAfter(monthly.getMaxRows(),plannedRows-monthly.getMaxRows());
      }
      SpreadsheetApp.flush();
      // Never tell the phone that the data were written before flush.
      props.setProperty('a:'+id,JSON.stringify({state:'written',accepted:j.rows.length,periods:j.periods.length,at:now}));
      props.deleteProperty(k); chunkKeys.forEach(x=>props.deleteProperty(x));
    }
  } finally { lock.releaseLock(); }
}

function archiveWriteReadings_(sheet, rows) {
    const n = sheet.getLastRow();
    const existing = n > 1 ? sheet.getRange(2,1,n-1,10).getValues() : [];
    const keys = new Map(existing.map((row,i) => [row[9], i+2]).filter(([key]) => key));
    const additions = [];
    for (const [id, month, day, code, name, val, prev, unit, apartment] of new Map(rows.map(r => [r[0],r])).values()) {
      const row = [month,day,archivePlain_(name),val,prev ?? '',archivePlain_(unit),'',code,archivePlain_(apartment),id];
      const line = keys.get(id);
      if (!line) additions.push(row);
      else if (row.some((value,i) => i !== 6 && (String(value).replace(/^'(?=[=+@-])/,'') !== String(existing[line-2][i])))) {
        // Do not overwrite handwritten notes.
        sheet.getRange(line,1,1,6).setValues([row.slice(0,6)]);
        sheet.getRange(line,8,1,3).setValues([row.slice(7)]);
      }
    }
    if (additions.length) {
      const end = n + additions.length;
      if (end > sheet.getMaxRows()) sheet.insertRowsAfter(sheet.getMaxRows(), end-sheet.getMaxRows());
      sheet.getRange(n+1,1,additions.length,2).setNumberFormat('@');
      sheet.getRange(n+1,1,additions.length,10).setValues(additions);
    }
}

function archiveWritePeriods_(sheet, periods) {
  const n = sheet.getLastRow();
  const existing = n > 1 ? sheet.getRange(2,1,n-1,9).getValues() : [];
  const ix = new Map(existing.map((row,i)=>[row[0],i]));
  const added = [];
  let modified = false;
  for (const [id,month,apt,currency,total,utilities,transfer,meters,charges] of new Map(periods.map(p=>[p[0],p])).values()) {
    const row = [id,month,archivePlain_(apt),currency,total ?? '',utilities ?? '',transfer ?? '',archivePlain_(meters),archivePlain_(charges)];
    if (!ix.has(id)) { added.push(row); modified = true; continue; }
    const i = ix.get(id);
    if (row.some((v,j)=> String(v).replace(/^'(?=[=+@-]|')/,'') !== String(existing[i][j]))) {
      sheet.getRange(i+2,1,1,9).setValues([row]);
      modified = true;
    }
  }
  if (added.length) {
    if (n+added.length > sheet.getMaxRows()) sheet.insertRowsAfter(sheet.getMaxRows(),n+added.length-sheet.getMaxRows());
    sheet.getRange(n+1,2,added.length,1).setNumberFormat('@');
    sheet.getRange(n+1,1,added.length,9).setValues(added);
  }
  return modified;
}

function archivePeriodValid_(p) {
  if (!Array.isArray(p) || p.length!==9) return false;
  const [id,month,apt,currency,total,utilities,transfer,meters,charges] = p;
  const money = n => n === null || (typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= Number.MAX_SAFE_INTEGER);
  const line = s => typeof s === 'string' && s.length <= 9000 && !/[\u0000-\u0009\u000b-\u001f]/.test(s);
  return typeof id==='string' && /^[A-Za-z0-9_-]{1,80}\|\d{4}-(0[1-9]|1[0-2])$/.test(id) && id.split('|')[1]===month &&
    typeof apt==='string' && apt.length>0 && apt.length<=55 && !/[\u0000-\u001f]/.test(apt) &&
    ['','₴','$','€','UAH','USD','EUR'].includes(currency) &&
    [total,utilities,transfer].every(money) && line(meters) && line(charges);
}

function archiveKeyMatches_(actual, expected) {
  const valid = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
  if (!valid(actual) || !valid(expected)) return false;
  let diff = 0;
  for (let i=0;i<64;i++) diff |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

function archivePlain_(s) {
  // Literal values only, never spreadsheet formulas from a meter label.
  return /^[\s]*[=+@-]|^'/.test(s) ? "'" + s : s;
}

function archiveRowValid_(r) {
  if (!Array.isArray(r) || r.length !== 9) return false;
  const [id, month, day, code, name, val, prev, unit, apartment] = r;
  const bounded = (s,n) => typeof s === 'string' && s.trim() && s.length <= n && !/[\u0000-\u001f]/.test(s);
  const number = v => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= Number.MAX_SAFE_INTEGER;
  const match = typeof id === 'string' && id.match(/^([a-zA-Z0-9_-]{1,80})\|([0-9-]{7})\|([a-zA-Z0-9_-]{1,80})\|([0-9-]*)$/);
  return !!match && match[2]===month && match[3]===code && match[4]===day &&
    /^\d{4}-(0[1-9]|1[0-2])$/.test(month) &&
    (day === '' || /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(day)) &&
    bounded(name,100) && number(val) && (prev === null || number(prev)) && bounded(unit,24) && bounded(apartment,55);
}
