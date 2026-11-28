// Private bookkeeping. Reads existing Drive archives; no changes to doPost or deployment.
const TA_KINDS = {'単勝':1,'複勝':1,'枠連':2,'馬連':2,'ワイド':2,'馬単':2,'3連複':3,'3連単':3};
const TA_SITES = ['','札幌','函館','福島','新潟','東京','中山','中京','京都','阪神','小倉'];

function setupTicketAccounting() {
  const props=PropertiesService.getScriptProperties();
  const active=SpreadsheetApp.getActiveSpreadsheet();
  if (active) props.setProperty('KEIBA_ACCOUNTING_SHEET_ID',active.getId());
  const ss=SpreadsheetApp.openById(props.getProperty('KEIBA_ACCOUNTING_SHEET_ID'));
  const config=ss.getSheetByName('設定');
  if(config && !props.getProperty('KEIBA_FOLDER_ID')) {
    const folderId=config.getRange('B1').getDisplayValue().trim();
    DriveApp.getFolderById(folderId).getName();
    props.setProperty('KEIBA_FOLDER_ID',folderId);
  }
  syncTicketAccounting();
  if (!ScriptApp.getProjectTriggers().some(t=>t.getHandlerFunction()==='syncTicketAccounting'))
    ScriptApp.newTrigger('syncTicketAccounting').timeBased().everyHours(2).create();
}

function ticketOutcome_(kind, selection, result) {
  if (!Object.hasOwnProperty.call(TA_KINDS,kind)) throw Error('券種不正');
  const ns=String(selection).split('-').map(Number);
  if(ns.length!==TA_KINDS[kind] || ns.some(n=>!Number.isInteger(n)||n<1||n>(kind==='枠連'?8:18)) ||
     (kind!=='枠連' && new Set(ns).size!==ns.length)) throw Error('組番不正');
  if(!['馬単','3連単'].includes(kind)) ns.sort((a,b)=>a-b);
  const key=ns.join('-');
  if(!result) return [key,'結果待ち',null];
  const scratch=(result.scratched||[]).map(Number);
  if(kind==='枠連' && scratch.length) return [key,'返還要確認',null];
  if(kind!=='枠連' && ns.some(n=>scratch.includes(n))) return [key,'返還',100];
  if(kind!=='枠連' && ns.some(n=>!(n in result.finish))) return [key,'馬番要確認',null];
  const table=result.payouts[kind];
  if(!table || !Object.keys(table).length) return [key,'払戻待ち',null];
  return key in table ? [key,'的中',table[key]] : [key,'不的中',0];
}

function ticketRows_(rows, results) {
  const keys=new Set(), groups=new Map();
  const details=rows.map((r,i)=>{
    if(r.every(x=>x==='')) return ['','','','',''];
    const [day,venue,race,kind,sel,planned,min,recorded,post,actual]=r;
    if(!/^\d{4}-\d\d-\d\d$/.test(day)||!TA_SITES.includes(venue)||!venue||
       !/^([1-9]|1[0-2])$/.test(String(race))) throw Error('日付・開催・R不正: 行'+(i+2));
    const id=[day,venue,race].join('/');
    const [combo,state,unit]=ticketOutcome_(kind,sel,results[id]);
    const key=[id,kind,combo].join('/');
    if(keys.has(key)) throw Error('同じ券が複数行: '+key);
    keys.add(key);
    if(planned!=='' && (!Number.isInteger(planned)||planned<=0||planned%100||
       !(Number(min)>=1)||!Number.isFinite(Number(min))||
       !/^\d\d:\d\d(:\d\d)?$/.test(recorded)||!/^\d\d:\d\d$/.test(post)||
       String(recorded).slice(0,5)>=post)) throw Error('提案額・最低倍率・発走前時刻を確認: '+key);
    if(actual!=='' && (!Number.isInteger(actual)||actual<0||actual%100)) throw Error('実購入額不正: '+key);
    function book(mode,amount){
      for(const period of [day,day.slice(0,4)]) for(const type of ['全券種',kind]){
        const group=[period,mode,type];const k=group.join('/');const g=groups.get(k)||[...group,0,0,0,0,0,0,0,0];
        // stake, payout, profit, ROI, pending stake, refunded stake, unentered, skips.
        if(amount==='') g[9]++;
        else if(amount===0) g[10]++;
        else if(unit===null) g[7]+=amount;
        else if(state==='返還') g[8]+=amount;
        else {g[3]+=amount;g[4]+=amount*unit/100;}
        g[5]=g[4]-g[3];g[6]=g[3]?g[4]/g[3]:'';groups.set(k,g);
      }
      return amount===''||unit===null?'':amount*unit/100;
    }
    const p=planned===''?'':book('提案全購入',planned);
    const a=book('実購入',actual);
    return [state,unit===null?'':unit,p,actual===''?'未入力':actual===0?'見送り':state,actual===0?0:a];
  });
  return {details,summary:[...groups.values()].sort((a,b)=>a.slice(0,3).join().localeCompare(b.slice(0,3).join()))};
}

function syncTicketAccounting() {
  const lock=LockService.getScriptLock();lock.waitLock(30000);
  try {
    const props=PropertiesService.getScriptProperties();
    const ss=SpreadsheetApp.openById(props.getProperty('KEIBA_ACCOUNTING_SHEET_ID'));
    const ledger=ss.getSheetByName('買い目'), summary=ss.getSheetByName('集計');
    if(!ledger||!summary) throw Error('台帳テンプレートを確認');
    const cache=ss.getSheetByName('_結果')||ss.insertSheet('_結果');
    const seen=ss.getSheetByName('_読込済')||ss.insertSheet('_読込済');
    const loaded=new Set(seen.getDataRange().getValues().flat().map(String));
    const results={};cache.getDataRange().getValues().forEach(([k,j])=>{if(k) results[k]=JSON.parse(j);});
    const root=DriveApp.getFolderById(props.getProperty('KEIBA_FOLDER_ID'));
    const histories=root.getFoldersByName('学習履歴');
    if(!histories.hasNext()) throw Error('学習履歴がありません');
    const months=histories.next().getFolders(), added=[];let dirty=false;
    const start=Date.now();
    while(months.hasNext() && Date.now()-start<150000){
      const folder=months.next();if(!/^\d{4}-\d{2}$/.test(folder.getName()))continue;
      const files=folder.getFiles();
      while(files.hasNext() && Date.now()-start<150000){
        const f=files.next();if(loaded.has(f.getId())||!/^history-[a-f0-9]{64}\.json$/.test(f.getName()))continue;
        const obj=JSON.parse(f.getBlob().getDataAsString('UTF-8'));
        if(obj.kind==='keiba_results_v1') for(const [id,r] of Object.entries(obj.results)){
          const m=id.match(/^(\d{4})_(\d{2})(\d{2})_(\d{2})_\d{2}_\d{2}_(\d{2})$/);
          if(!m||!TA_SITES[+m[4]])throw Error('非対応レースID: '+id);
          const k=m[1]+'-'+m[2]+'-'+m[3]+'/'+TA_SITES[+m[4]]+'/'+Number(m[5]);
          if(!results[k]||Date.parse(r.fetched_at)>Date.parse(results[k].fetched_at)){results[k]=r;dirty=true;}
        }
        added.push([f.getId()]);
      }
    }
    function write(sh,row,vals){if(!vals.length)return;
      const end=row+vals.length-1;if(end>sh.getMaxRows())sh.insertRowsAfter(sh.getMaxRows(),end-sh.getMaxRows());
      sh.getRange(row,1,vals.length,vals[0].length).setValues(vals);}
    if(dirty)write(cache,1,Object.entries(results).map(([k,r])=>[k,JSON.stringify(r)]));
    if(added.length)write(seen,seen.getLastRow()+1,added);
    cache.hideSheet();seen.hideSheet();
    const n=ledger.getLastRow()-1;
    const rows=n?ledger.getRange(2,1,n,10).getValues():[];
    const report=ticketRows_(rows,results);
    if(n)ledger.getRange(2,11,n,5).setValues(report.details);
    const old=summary.getLastRow();
    write(summary,2,report.summary);
    if(old>report.summary.length+1)summary.getRange(report.summary.length+2,1,old-report.summary.length-1,11).clearContent();
    if(report.summary.length)summary.getRange(2,7,report.summary.length,1).setNumberFormat('0.0%');
    summary.getRange('M1').setValue('最終集計');summary.getRange('M2').setValue(new Date());
  } finally {lock.releaseLock();}
}
