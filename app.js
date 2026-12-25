const APP_VERSION='1.0.1';
const DATA_SCHEMA_VERSION=1;
const REQUIRED_FINANCE_ENGINE_VERSION='1.0.5';
const FINANCE_ENGINE_FILE='finance-engine-1.0.5.js';
const Finance=window.FlowMapFinance;
const FORECAST_MONTHS=6;
let financeRuntimeStatus={ok:false,testsPassed:0,detail:'Not checked'};
// Keep the legacy DB name so existing local data survives the FlowMap rebrand.
const DB_NAME='billhub-db', DB_VERSION=1;
let db, state=null, lastProjection=[];
let activeItem=null, editingRuleId=null, editingIncomeId=null, extraRelatedRuleId=null;
let pendingRestore=null, undoStack=[], toastTimer=null;
const openMonths=new Set();
window.addEventListener('pageshow',event=>{
 if(event.persisted && state){openMonths.clear();renderDashboard()}
});
let currentPlanPane='auditPane', auditMonthKey=null;
let updateGuardNotice=null;
let updateInfo={status:'checking',latest:null,checkedAt:null,error:null};
let balanceAllocationDraft={};

const $=id=>document.getElementById(id);
const stamp=value=>new Date(value).toLocaleString('en-US',{month:'short',day:'numeric',year:'numeric',hour:'numeric',minute:'2-digit'});
const money=n=>new Intl.NumberFormat('en-US',{style:'currency',currency:'USD'}).format(Number(n||0));
const localDate=d=>{
  if(typeof d==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(d)) return new Date(d+'T12:00:00');
  return new Date(d);
};
const dstr=d=>localDate(d).toLocaleDateString('en-US',{month:'short',day:'numeric',year:'numeric'});
const isoDate=d=>{
  const x=new Date(d); x.setHours(12,0,0,0);
  return x.toISOString().slice(0,10);
};
const todayISO=()=>isoDate(new Date());
const uid=()=>crypto.randomUUID();
const nowISO=()=>new Date().toISOString();
const minBalanceFloor=()=>{
  const raw=state?.preferences?.minimumBalance;
  const n=raw===undefined||raw===null||raw===''?500:Number(raw);
  return Number.isFinite(n)&&n>=0?n:500;
};

function startupFailure(title,detail){
  const allViews=document.querySelectorAll('#app > section');
  allViews.forEach(x=>x.classList.add('hidden'));
  let view=$('startupBlockView');
  if(!view){
    view=document.createElement('section');view.id='startupBlockView';view.className='panel';
    view.innerHTML='<h2 id="startupBlockTitle">FlowMap stopped safely</h2><p id="startupBlockDetail" class="muted"></p><button id="startupRepairBtn" type="button">Repair app files</button><p class="muted small">This only refreshes FlowMap app files. It does not delete or change your financial data.</p>';
    $('app')?.prepend(view);
    $('startupRepairBtn')?.addEventListener('click',repairAppFiles);
  }
  view.classList.remove('hidden');
  const titleEl=$('startupBlockTitle'),detailEl=$('startupBlockDetail');
  if(titleEl)titleEl.textContent=title||'FlowMap stopped safely';
  if(detailEl)detailEl.textContent=detail||'FlowMap did not start because its finance engine could not be verified.';
  document.querySelector('.bottomnav')?.classList.add('hidden');
  $('backupBtn')?.classList.add('hidden');
}

async function repairAppFiles(){
  const btn=$('startupRepairBtn');
  if(btn){btn.disabled=true;btn.textContent='Repairing…'}
  try{
    if('caches' in window){for(const k of await caches.keys())if(k.startsWith('flowmap-shell-'))await caches.delete(k)}
    if('serviceWorker' in navigator){for(const r of await navigator.serviceWorker.getRegistrations())if(r.scope===new URL('./',location.href).href)await r.unregister()}
    const u=new URL(window.location.href);u.searchParams.set('flowmapRepair',Date.now().toString());
    window.location.replace(u.toString());
  }catch(err){
    if(btn){btn.disabled=false;btn.textContent='Repair app files'}
    alert('FlowMap could not refresh its app files automatically. Your financial data was not changed.');
  }
}

function runFinanceEngineContractTests(){
  const failures=[];
  try{
    if(!Finance)throw new Error('Finance engine did not load.');
    if(Finance.VERSION!==REQUIRED_FINANCE_ENGINE_VERSION)throw new Error(`Expected engine ${REQUIRED_FINANCE_ENGINE_VERSION}, loaded ${Finance.VERSION||'unknown'}.`);
    const required=['projectedItems','monthBuckets','projection','pendingTotal','availableSpendingPools','protectedFingerprint','cents'];
    for(const fn of required)if(typeof Finance[fn]!=='function')throw new Error(`Finance engine is missing ${fn}().`);

    // Contract 1: a resolved skip dated before the current checkpoint must still
    // suppress the intended later recurring occurrence in that same month.
    const skippedState={
      balance:{amount:1000,updatedAt:'2026-09-11T12:00:00'},
      bills:[{id:'student-rule',name:'Student Loans',amount:460,category:'Debt',kind:'bill',schedule:'monthly_day',day:25,active:true}],
      incomeRules:[],
      manualItems:[{id:'sep-skip',type:'expense',kind:'bill',name:'Student Loans',amount:0,date:'2026-09-10',status:'skipped',generated:false,overrideRuleId:'student-rule',overrideRuleName:'Student Loans',overrideMonth:'2026-09',originalAmount:460}],
      categories:[],balanceHistory:[],reconciledEventIds:[],goals:[],preferences:{}
    };
    const skippedItems=Finance.projectedItems(skippedState,2);
    if(skippedItems.some(x=>x.ruleId==='student-rule'&&x.date==='2026-09-25'))failures.push('past skip did not suppress September occurrence');
    if(!skippedItems.some(x=>x.ruleId==='student-rule'&&x.date==='2026-10-25'))failures.push('October recurring occurrence was incorrectly suppressed');

    // Contract 2: unresolved prior-month outflows remain in the forecast after
    // the checkpoint advances into a new month.
    const carryState={
      balance:{amount:1000,updatedAt:'2026-09-11T12:00:00'},bills:[],incomeRules:[],
      manualItems:[{id:'old-pending',type:'expense',kind:'bill',name:'Old Pending',amount:125,date:'2026-08-31',status:'pending',generated:false}],
      categories:[],balanceHistory:[],reconciledEventIds:[],goals:[],preferences:{}
    };
    const carry=Finance.projectedItems(carryState,1).filter(x=>x.id==='old-pending');
    if(carry.length!==1||carry[0].forecastDate!=='2026-09-11'||!carry[0].carriedOverdue)failures.push('pending carry-forward contract failed');

    // Contract 3: resolving one occurrence of a multi-occurrence recurring rule
    // must not suppress its sibling occurrence later in the same month.
    const multiState={
      balance:{amount:0,updatedAt:'2026-09-01T12:00:00'},bills:[],
      incomeRules:[{id:'css-rule',name:'CSS',amount:2425,schedule:'twice_monthly',active:true}],
      manualItems:[{id:'css-10',type:'income',kind:'paycheck',name:'CSS',amount:2425,date:'2026-09-10',status:'received',generated:false,overrideRuleId:'css-rule',overrideOccurrenceDate:'2026-09-10',overrideMonth:'2026-09'}],
      categories:[],balanceHistory:[],reconciledEventIds:[],goals:[],preferences:{}
    };
    const multi=Finance.projectedItems(multiState,1);
    if(!multi.some(x=>x.ruleId==='css-rule'&&x.date==='2026-09-25'))failures.push('multi-occurrence sibling suppression contract failed');

    // Contract 4: the recurring rule remains authoritative for spending-pool
    // classification even when a current occurrence carries a legacy kind.
    const poolState={
      balance:{amount:500,updatedAt:'2026-09-11T12:00:00'},
      bills:[{id:'pool-rule',name:'Apple',amount:150,category:'Subscriptions',kind:'pool',schedule:'monthly_day',day:11,active:true}],incomeRules:[],
      manualItems:[{id:'apple-legacy',type:'expense',kind:'bill',name:'Apple actual',amount:80,date:'2026-09-11',status:'pending',generated:false,overrideRuleId:'pool-rule',overrideMonth:'2026-09'}],
      categories:[],balanceHistory:[],reconciledEventIds:[],goals:[],preferences:{}
    };
    if(!Finance.availableSpendingPools(poolState).some(x=>x.id==='apple-legacy'&&x.kind==='pool'))failures.push('spending-pool classification contract failed');
    const sample=Finance.genIncomeOccurrences({incomeRules:[{id:'pay',schedule:'twice_monthly',payDays:[5,31],amount:1}]},new Date(2027,1,1),new Date(2027,2,1));
    if(sample.map(x=>x.date).join()!=='2027-02-05,2027-02-28')failures.push('pay dates contract failed');
  }catch(err){failures.push(err.message||String(err))}
  return failures.length?{ok:false,testsPassed:0,detail:failures.join('; ')}:{ok:true,testsPassed:5,detail:'Finance engine verified'};
}

function runReadOnlyStateChecks(s){
  if(!s)return {ok:true,checks:0,detail:'No local financial state yet'};
  const failures=[];let checks=0;
  try{
    const buckets=Finance.monthBuckets(s,FORECAST_MONTHS),proj=Finance.projection(s,FORECAST_MONTHS),items=Finance.projectedItems(s,FORECAST_MONTHS);
    for(const b of buckets){
      checks++;
      if(Finance.cents(b.opening)+Finance.cents(b.income)-Finance.cents(b.expenses)!==Finance.cents(b.ending))failures.push(`${b.key} arithmetic does not tie`);
    }
    for(let i=1;i<buckets.length;i++){
      checks++;
      if(Finance.cents(buckets[i-1].ending)!==Finance.cents(buckets[i].opening))failures.push(`${buckets[i].key} opening does not equal prior ending`);
    }
    if(buckets.length){checks++;if(Finance.cents(buckets[buckets.length-1].ending)!==Finance.cents(proj.ending))failures.push('forecast ending does not match projection ending')}

    const projectedIds=new Map();
    for(const x of items)projectedIds.set(x.id,(projectedIds.get(x.id)||0)+1);
    checks++;
    const duplicateProjected=[...projectedIds].filter(([,n])=>n>1).map(([id])=>id);
    if(duplicateProjected.length)failures.push(`duplicate projected ids: ${duplicateProjected.slice(0,3).join(', ')}`);

    const idGroups=[['bill',s.bills||[]],['income',s.incomeRules||[]],['manual',s.manualItems||[]]];
    for(const [label,arr] of idGroups){
      const seen=new Set();for(const x of arr){if(!x?.id)continue;if(seen.has(x.id))failures.push(`duplicate ${label} id ${x.id}`);seen.add(x.id)}checks++;
    }

    // Every unresolved manual item that falls inside (or before) the forecast
    // horizon must be represented exactly once by the production projection.
    const start=Finance.localDate(s.balance?.updatedAt||new Date());start.setHours(0,0,0,0);
    const end=new Date(start.getFullYear(),start.getMonth()+FORECAST_MONTHS,0,23,59,59,999);
    for(const x of (s.manualItems||[])){
      if(!x?.date)continue;
      if(!(Finance.isUnresolvedOutflow(x)||Finance.isUnresolvedIncome(x)))continue;
      const dt=Finance.localDate(x.date);if(dt>end)continue;
      checks++;
      const n=projectedIds.get(x.id)||0;
      if(n!==1)failures.push(`${x.name||x.id} unresolved occurrence appears ${n} times`);
    }
  }catch(err){failures.push(err.message||String(err))}
  return failures.length?{ok:false,checks,detail:failures.join('; ')}:{ok:true,checks,detail:'Current financial state passed read-only checks'};
}

function openDB(){
  return new Promise((resolve,reject)=>{
    const req=indexedDB.open(DB_NAME,DB_VERSION);
    req.onupgradeneeded=()=>{
      const x=req.result;
      if(!x.objectStoreNames.contains('kv')) x.createObjectStore('kv');
    };
    req.onsuccess=()=>{db=req.result;resolve(db)};
    req.onerror=()=>reject(req.error);
  });
}
function idbGet(k){return new Promise((res,rej)=>{const r=db.transaction('kv').objectStore('kv').get(k);r.onsuccess=()=>res(r.result);r.onerror=()=>rej(r.error)})}
function idbSet(k,v){return new Promise((res,rej)=>{const t=db.transaction('kv','readwrite');t.objectStore('kv').put(v,k);t.oncomplete=()=>res();t.onerror=()=>rej(t.error)})}
function idbDel(k){return new Promise((res,rej)=>{const t=db.transaction('kv','readwrite');t.objectStore('kv').delete(k);t.oncomplete=()=>res();t.onerror=()=>rej(t.error)})}

function financialCoreV1(s){
  if(!s)return null;
  return {
    categories:s.categories||[],
    balance:s.balance||null,
    balanceHistory:s.balanceHistory||[],
    bills:s.bills||[],
    incomeRules:s.incomeRules||[],
    manualItems:s.manualItems||[],
    reconciledEventIds:s.reconciledEventIds||[]
  };
}
function protectedCore(s){
  if(!s)return null;
  return {
    ...financialCoreV1(s),
    goals:Array.isArray(s.goals)?s.goals:[],
    preferences:s.preferences||{}
  };
}
function protectedCoreJSON(s){return JSON.stringify(protectedCore(s))}
function protectedCoreStable(s){return Finance.protectedFingerprint(s)}
async function armUpdateGuard(reason='refresh'){
  if(!state)return;
  const snapshot=structuredClone(state);
  await idbSet('updateGuard',{
    guardVersion:3,
    createdAt:nowISO(),
    fromVersion:APP_VERSION,
    reason,
    core:protectedCoreStable(snapshot),
    state:snapshot
  });
}
async function verifyUpdateGuard(current){
  const guard=await idbGet('updateGuard');
  if(!guard)return current;
  // v0.5 protected the original financial core; later releases also protected legacy planning/settings with
  // insertion-order JSON; v0.7+ uses a canonical fingerprint so harmless key order
  // differences cannot trigger a false rollback.
  const currentCore=guard.guardVersion>=3
    ?protectedCoreStable(current)
    :guard.guardVersion===2
      ?protectedCoreJSON(current)
      :JSON.stringify(financialCoreV1(current));
  const unchanged=currentCore===guard.core;
  if(!unchanged){
    await idbSet('state',guard.state);
    await idbDel('updateGuard');
    updateGuardNotice='FlowMap blocked an update because protected data changed. Your pre-update data was restored.';
    return structuredClone(guard.state);
  }
  await idbDel('updateGuard');
  updateGuardNotice='Update verified';
  return current;
}

function blankState(){
 return {
  version:APP_VERSION,
  schemaVersion:DATA_SCHEMA_VERSION,
  createdAt:nowISO(),
  categories:['Housing','Utilities','Vehicles','Fuel','Food','Insurance','Debt','Kids','School','Sports','Subscriptions','Taxes','Medical','Personal','Savings','Miscellaneous','Other'],
  balance:{amount:0,updatedAt:null},
  balanceHistory:[],
  bills:[],
  incomeRules:[],
  manualItems:[],
  reconciledEventIds:[],
  reserves:[],
  goals:[],
  preferences:{minimumBalance:500},
  activity:[],
  backupMeta:{lastExportAt:null,lastExportVersion:null}
 };
}
async function save(){
  if(state) await idbSet('state',state);
  renderAll();
}

function logActivity(action,detail=''){
  if(!state)return;
  state.activity=state.activity||[];
  state.activity.unshift({id:uid(),at:nowISO(),action,detail});
  state.activity=state.activity.slice(0,60);
}
const UNDO_LIMIT=10;
function currentUndo(){return undoStack.length?undoStack[undoStack.length-1]:null}
function prepareUndo(label,{preserveAudit=true}={}){
  if(!state)return;
  undoStack.push({label,state:structuredClone(state),preserveAudit});
  if(undoStack.length>UNDO_LIMIT)undoStack.shift();
}
function showToast(text,allowUndo=false){
  clearTimeout(toastTimer);
  $('toastText').textContent=text;
  $('toastUndoBtn').classList.toggle('hidden',!allowUndo||!currentUndo());
  $('toast').classList.remove('hidden');
  toastTimer=setTimeout(()=>$('toast').classList.add('hidden'),5000);
}
document.querySelectorAll('form button[value="cancel"]').forEach(button=>{
 button.addEventListener('click',()=>button.closest('dialog').close('cancel'));
});
let busy=false;
function onWrite(id,eventName,handler){
 const control=$(id);
 control.addEventListener(eventName,async event=>{
   event.preventDefault();
   const dialog=control.closest('dialog');
   if(busy||control.disabled||(dialog&&!dialog.open))return;
   busy=true;
   const buttons=eventName==='submit'?[...control.querySelectorAll('button:not(:disabled)')]:[control];
   buttons.forEach(b=>b.disabled=true);
   const blockClose=e=>e.preventDefault();
   dialog?.addEventListener('cancel',blockClose);
   try{await handler(event)}
   catch(error){
     console.error(error);
     alert('Action interrupted. Check History before retrying.');
   }finally{
     dialog?.removeEventListener('cancel',blockClose);
     buttons.forEach(b=>b.disabled=false);
     busy=false;
     if(state)$('undoLastActionBtn').disabled=!currentUndo();
   }
 });
}
async function commitAction(label,detail,mutator,{toast=true}={}){
  const before=structuredClone(state),history=undoStack.slice();
  try{
    prepareUndo(label);
    await mutator();
    logActivity(label,detail);
    await idbSet('state',state);
  }catch(err){state=before;undoStack=history;throw err}
  renderAll();
  if(toast)showToast(label,true);
}
async function undoLastAction(){
  const previous=state;
  const entry=undoStack.pop();
  if(!entry)return;
  const currentActivity=structuredClone(state.activity||[]);
  const currentBackupMeta=structuredClone(state.backupMeta||{});
  state=structuredClone(entry.state);
  if(entry.preserveAudit){
    state.activity=currentActivity;
    state.backupMeta=currentBackupMeta;
  }
  logActivity('Undo',`Reverted: ${entry.label}`);
  try{await idbSet('state',state)}catch(err){state=previous;undoStack.push(entry);throw err}
  renderAll();
  showToast(`Undid: ${entry.label}`,undoStack.length>0);
}
function friendlyStatus(value,type='expense'){
  const map={upcoming:type==='income'?'Expected':'Upcoming',pending:'Pending',cleared:'Cleared',received:'Received',skipped:'Skipped'};
  return map[value]||String(value||'').replaceAll('_',' ');
}
function shortDate(value){
  if(!value)return '—';
  return localDate(value).toLocaleDateString('en-US',{month:'short',day:'numeric'});
}
function scheduleText(r){
  if(!r)return '';
  if(r.schedule==='monthly_day')return `${r.day}${ordinal(r.day)}`;
  if(r.schedule==='biweekly')return r.anchor?`every 2 weeks from ${shortDate(r.anchor)}`:'every 2 weeks';
  if(r.schedule==='second_monday')return '2nd Monday';
  if(r.schedule==='twice_monthly')return Finance.payDays(r).map(d=>d+ordinal(d)).join(' & ');
  return String(r.schedule||'').replaceAll('_',' ');
}
function changedParts(before,next,type='expense'){
  const parts=[];
  if((before.name||'')!==(next.name||''))parts.push(`Name “${before.name||''}” → “${next.name||''}”`);
  if(Finance.cents(before.amount||0)!==Finance.cents(next.amount||0))parts.push(`${money(before.amount)} → ${money(next.amount)}`);
  if((before.date||'')!==(next.date||''))parts.push(`${shortDate(before.date)} → ${shortDate(next.date)}`);
  if((before.status||'')!==(next.status||''))parts.push(`${friendlyStatus(before.status,type)} → ${friendlyStatus(next.status,type)}`);
  if((before.category||'')!==(next.category||''))parts.push(`${before.category||'Other'} → ${next.category||'Other'}`);
  return parts;
}
function itemHistoryLabel(before,next){
  const name=next.name||before.name||'Entry';
  const nameChanged=(before.name||'')!==(next.name||'');
  const dateChanged=(before.date||'')!==(next.date||'');
  const amountChanged=Finance.cents(before.amount||0)!==Finance.cents(next.amount||0);
  const statusChanged=(before.status||'')!==(next.status||'');
  const categoryChanged=(before.category||'')!==(next.category||'');
  const changeCount=[nameChanged,dateChanged,amountChanged,statusChanged,categoryChanged].filter(Boolean).length;
  if(changeCount===1&&nameChanged)return `${name} renamed`;
  if(changeCount===1&&dateChanged)return `${name} moved`;
  if(changeCount===1&&amountChanged)return `${name} amount updated`;
  if(changeCount===1&&statusChanged)return `${name} marked ${friendlyStatus(next.status,next.type||before.type)}`;
  if(changeCount===1&&categoryChanged)return `${name} category updated`;
  return `${name} updated`;
}
function legacyActivityTitle(action){
  const map={
    'Month entry updated':'Entry adjusted',
    'Recurring bill updated':'Recurring bill updated',
    'Recurring income updated':'Income schedule updated',
    'Balance updated':'Balance reconciled',
    'Extra added':'One-time expense added',
    'Catch-up added':'Catch-up payment added',
    'Entry deleted':'One-time entry deleted',
    'Month skipped':'Occurrence skipped'
  };
  return map[action]||action;
}

function addMonths(date,n){const d=new Date(date);d.setMonth(d.getMonth()+n);return d}
function secondMonday(year,month){
  const d=new Date(year,month,1,12);
  const dow=d.getDay();
  const firstMonday=1+((1-dow+7)%7);
  return new Date(year,month,firstMonday+7,12);
}
function safeDay(year,month,day){
  const last=new Date(year,month+1,0).getDate();
  return new Date(year,month,Math.min(day,last),12);
}
function biweeklyDates(anchor,start,end){
  let a=new Date(anchor+'T12:00:00');
  while(a>start) a=new Date(a.getTime()-14*86400000);
  while(a<start) a=new Date(a.getTime()+14*86400000);
  const arr=[]; for(let d=new Date(a);d<=end;d=new Date(d.getTime()+14*86400000))arr.push(new Date(d));
  return arr;
}

function genBillOccurrences(start,end){return Finance.genBillOccurrences(state,start,end)}
function genIncomeOccurrences(start,end){return Finance.genIncomeOccurrences(state,start,end)}

function isResolvedItem(x){return Finance.isResolved(x)}
function isUnresolvedOutflow(x){return Finance.isUnresolvedOutflow(x)}
function isUnresolvedIncome(x){return Finance.isUnresolvedIncome(x)}
function isOverdueItem(x){
 if(!x||isResolvedItem(x)||!x.date)return false;
 const checkpoint=state.balance.updatedAt?new Date(state.balance.updatedAt):new Date();
 const start=new Date(checkpoint);start.setHours(0,0,0,0);
 return new Date(x.date+'T12:00:00')<start;
}

// Before a balance checkpoint moves past a recurring due date, preserve the
// generated occurrence as a month-specific ledger item. This applies to both
// outflows and expected income. Passing time never resolves money by itself.
function materializeDueRecurringItems(cutoffISO){
 const due=Finance.dueRecurringOccurrences(state,cutoffISO,{includeIncome:true});
 if(!due.length)return 0;
 const manuals=state.manualItems||[];
 for(const x of due){
   const m={...x,id:uid(),generated:false,overrideRuleId:x.ruleId,overrideRuleName:x.name,overrideMonth:x.date.slice(0,7),overrideOccurrenceDate:x.date,reconciled:false,materializedDueAt:nowISO()};
   delete m.ruleId;
   manuals.push(m);
 }
 state.manualItems=manuals;
 return due.length;
}

function projectedItems(months=FORECAST_MONTHS,additionalItems=[]){return Finance.projectedItems(state,months,additionalItems)}
function projection(months=FORECAST_MONTHS,additionalItems=[]){return Finance.projection(state,months,additionalItems)}
function monthBuckets(months=FORECAST_MONTHS,additionalItems=[]){return Finance.monthBuckets(state,months,additionalItems)}

function displayStateBadge(x){
 const status=x.status||'upcoming';
 // Marker precedence is intentionally deterministic:
 // Pending is the only marker once submitted; unresolved pools show only Pool;
 // Overdue replaces Upcoming. Resolved states stand alone.
 if(status==='pending')return ['PENDING','pending'];
 if(status==='cleared')return ['CLEARED','cleared'];
 if(status==='received')return ['RECEIVED','cleared'];
 if(status==='skipped')return ['SKIPPED','skipped'];
 if(x.kind==='pool')return ['POOL','pool'];
 if(isOverdueItem(x))return ['OVERDUE','overdue'];
 return ['UPCOMING','upcoming'];
}
function statusBadge(x){
 const [label,cls]=displayStateBadge(x);
 return `<span class="badge ${cls}">${label}</span>`;
}
function entryTags(x){
 const status=x.status||'upcoming';
 // Pending, resolved items, and pools never carry secondary markers.
 if(status==='pending'||status==='cleared'||status==='received'||status==='skipped'||x.kind==='pool')return '';
 let tag=null;
 if(x.kind==='catchup')tag=['CATCH-UP','catchup'];
 else if(x.kind==='extra')tag=['EXTRA','extra'];
 else if(x.kind==='reconciliation')tag=['RECONCILE','reconcile'];
 else if(x.kind==='savings_transfer')tag=['TRANSFER','transfer'];
 else if(x.overrideRuleId)tag=['OVERRIDE','override'];
 if(!tag)return '';
 return `<span class="entry-badges"><span class="entry-tag ${tag[1]}">${tag[0]}</span></span>`;
}
function cashItemHTML(x,{showAfter=true}={}){
 return `<div class="month-cash-item ${x.type==='income'?'income':''} ${x.status==='pending'?'pending':''}" data-id="${x.id}">
   <div class="cash-date">${new Date(x.date+'T12:00:00').toLocaleDateString('en-US',{month:'short',day:'numeric'})}</div>
   <div class="cash-main">
     <strong>${escapeHTML(x.name)}</strong>${statusBadge(x)}${entryTags(x)}
     <div class="muted small">${x.category||''}${x.dueDay?` · due ${x.dueDay}${ordinal(x.dueDay)}`:''}</div>
   </div>
   <div class="cash-money">
     <div class="amt ${x.type==='income'?'positive':''}">${x.type==='income'?'+':'-'}${money(x.amount)}</div>
     ${showAfter?`<div class="muted small">after ${money(x.projectedAfter??x.projectedBalance)}</div>`:''}
   </div>
   <div class="cash-chevron">›</div>
 </div>`;
}
function monthMathHTML(m){
 return `<div><span>Starting</span><strong>${money(m.opening)}</strong></div>
   <div><span>Income</span><strong class="positive">+${money(m.income)}</strong></div>
   <div><span>Outflow</span><strong>-${money(m.expenses)}</strong></div>
   <div><span>End</span><strong class="${m.ending<0?'negative':''}">${money(m.ending)}</strong></div>`;
}

function escapeHTML(v){return String(v??'').replace(/[&<>'"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[c]))}
function updateReminders(){
 if(!state)return;
 const age=daysSince(state.balance.updatedAt);
 const due=!state.backupMeta?.lastExportAt||daysSince(state.backupMeta.lastExportAt)>=14;
 $('backupBtn').classList.toggle('due',due);
 $('backupBtn').setAttribute('aria-label',due?'Back up · recommended':'Back up');
 $('balanceUpdated').classList.toggle('stale',age!==null&&age>=3);
 $('balanceUpdated').textContent=age===null?'Not updated':age>=3?`Updated ${age} days ago`:`Updated ${stamp(state.balance.updatedAt)}`;
}
document.addEventListener('visibilitychange',()=>{if(!document.hidden)updateReminders()});
setInterval(()=>{if(!document.hidden)updateReminders()},60000);
function monthlyLow(m){
 let amount=m.opening,entry=null;
 for(const x of m.items)if(x.projectedAfter<amount){entry=x;amount=x.projectedAfter}
 return {amount,entry};
}
function renderDashboard(){
 $('currentBalance').textContent=money(state.balance.amount);
 $('currentBalance').closest('.card').classList.toggle('overdrawn',state.balance.amount<0);
 updateReminders();
 const p=projection(FORECAST_MONTHS);
 const buckets=monthBuckets(FORECAST_MONTHS);
 lastProjection=p.rows;
 const pending=Finance.pendingTotal(state);
 $('pendingOutflows').textContent=money(pending);
 const ni=p.items.find(x=>x.type==='income'&&x.status!=='received'&&x.status!=='skipped');
 $('nextIncome').textContent=ni?money(ni.amount):'$0.00';
 $('nextIncomeDate').textContent=ni?`${ni.name} · ${dstr(ni.date)}`:'—';
 const floor=minBalanceFloor();
 $('lowestBalance').textContent=money(p.low);
 $('lowCard').classList.toggle('overdrawn',p.low<0);
 $('lowCard').classList.toggle('under-minimum',p.low>=0&&p.low<floor);
 $('lowestBalance').className='metric '+(p.low<floor?'negative':p.low===floor?'below-floor':'positive');
 $('lowestBalanceDate').textContent=dstr(p.lowDate);
 const floorGap=p.low-floor;
 $('lowestBalanceFloor').textContent=floorGap===0?'At minimum':floorGap>0?`${money(floorGap)} above ${money(floor)} minimum`:`${money(Math.abs(floorGap))} below ${money(floor)} minimum`;
 $('lowestBalanceFloor').className=`muted small floor-status ${floorGap<0?'negative':floorGap===0?'below-floor-text':'safe-floor-text'}`;

 $('monthCards').innerHTML=buckets.map((m,index)=>{
   const current=index===0;
   const low=monthlyLow(m);
   const lowDate=low.entry?shortDate(low.entry.forecastDate||low.entry.date):'Opening';
   const lowClass=low.amount<0?'overdrawn':low.amount<floor?'negative':low.amount===floor?'below-floor':'';
   const open=openMonths.has(m.key);
   const titleBadge=current?'<span class="current-pill">Current</span>':(m.threePaySources.length?`<span class="payday-badge">3× ${m.threePaySources.join(', ')}</span>`:'');
   const toggleAttrs=`data-toggle-month="${m.key}" role="button" tabindex="0" aria-expanded="${open}"`;
   return `<section class="forecast-accordion ${current?'current-month':''} ${open?'open':''}">
     <div class="forecast-summary forecast-toggle" ${toggleAttrs}>
       <div class="forecast-summary-top">
         <div class="forecast-title-line"><strong>${m.longLabel}</strong>${titleBadge}</div>
         <div class="forecast-net ${m.net<0?'net-outflow':'positive'}">${m.net>=0?'+':''}${money(m.net)}</div>
       </div>
       <div class="forecast-summary-math">
         <div><span>Start</span><strong>${money(m.opening)}</strong></div>
         <div><span>Income</span><strong class="positive">+${money(m.income)}</strong></div>
         <div><span>Outflow</span><strong>-${money(m.expenses)}</strong></div>
         <div><span>End</span><strong class="${m.ending<0?'negative':''}">${money(m.ending)}</strong></div>
       </div>
       <span class="forecast-caret" aria-hidden="true">${open?'−':'+'}</span>
       <div class="month-low ${lowClass}">Low ${money(low.amount)} · ${lowDate}${low.amount<0?' · Below zero':low.amount<floor?' · Below minimum':''}</div>
     </div>
     <div class="forecast-body ${open?'':'hidden'}">
       <div class="month-cash-list">${m.items.length?m.items.map(x=>cashItemHTML(x)).join(''):'<div class="empty-month">No remaining entries</div>'}</div>
     </div>
   </section>`;
 }).join('');

 document.querySelectorAll('#monthCards .month-cash-item').forEach(el=>el.addEventListener('click',()=>openItemDialog(el.dataset.id)));
 document.querySelectorAll('#monthCards [data-toggle-month]').forEach(el=>{
   const toggle=()=>{
     const key=el.dataset.toggleMonth;
     const open=!openMonths.has(key);
     if(open)openMonths.add(key);else openMonths.delete(key);
     el.setAttribute('aria-expanded',String(open));
     el.querySelector('.forecast-caret').textContent=open?'−':'+';
     el.parentElement.classList.toggle('open',open);
     el.nextElementSibling.classList.toggle('hidden',!open);
   };
   el.addEventListener('click',toggle);
   el.addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();toggle()}});
 });
}
function auditMonthRange(key){
 const [year,month]=key.split('-').map(Number);
 return {start:new Date(year,month-1,1,0,0,0,0),end:new Date(year,month,0,23,59,59,999)};
}
function auditRuleForOccurrence(x){
 return x.type==='income'
   ?(state.incomeRules||[]).find(r=>r.id===x.ruleId)
   :(state.bills||[]).find(r=>r.id===x.ruleId);
}
function auditHasMultipleOccurrences(rule){return !!rule&&['biweekly','twice_monthly'].includes(rule.schedule)}
function auditOverrideFor(expected){
 const rule=auditRuleForOccurrence(expected),month=expected.date.slice(0,7);
 const candidates=(state.manualItems||[]).filter(x=>x.overrideRuleId===expected.ruleId);
 const exact=candidates.find(x=>(x.overrideOccurrenceDate||x.originalOccurrenceDate||x.date)===expected.date);
 if(exact)return exact;
 if(!auditHasMultipleOccurrences(rule))return candidates.find(x=>(x.overrideMonth||String(x.date||'').slice(0,7))===month)||null;
 return null;
}
function auditProjectedOccurrence(expected,rows){
 return rows.find(x=>x.id===expected.id)||rows.find(x=>{
   const source=x.overrideOccurrenceDate||x.originalOccurrenceDate||x.date;
   return x.overrideRuleId===expected.ruleId&&source===expected.date;
 })||null;
}
function auditOccurrenceRow(expected,checkpointISO,projectedRows){
 const override=auditOverrideFor(expected),projected=auditProjectedOccurrence(expected,projectedRows);
 const rule=auditRuleForOccurrence(expected);
 let effective=override||projected||expected,status='Upcoming',statusClass='upcoming',accounted=true,note='';
 if(override){
   if(override.status==='skipped'){status='Skipped';statusClass='skipped'}
   else if(override.status==='pending'){status='Pending';statusClass='pending'}
   else if(override.status==='cleared'){status='Cleared';statusClass='cleared'}
   else if(override.status==='received'){status='Received';statusClass='received'}
   else {status='Upcoming';statusClass='upcoming'}
   if(Math.abs((+override.amount||0)-(+expected.amount||0))>=0.005)note=[note,`Default ${money(expected.amount)}`].filter(Boolean).join(' · ');
 }else if(expected.date<checkpointISO){
   status='Before balance update';statusClass='checkpoint';effective=expected;
   note='Status unverified';
 }else if(projected){
   status=projected.status==='pending'?'Pending':'Upcoming';statusClass=projected.status==='pending'?'pending':'upcoming';effective=projected;
 }else{
   status='Missing';statusClass='missing';accounted=false;effective=expected;
   note='Missing from forecast';
 }
 return {expected,effective,rule,status,statusClass,accounted,note};
}
function auditRowHTML(row){
 const x=row.effective,expected=row.expected;
 const amount=(row.status==='Skipped')?0:(+x.amount||0);
 const dateText=x.date!==expected.date&&row.status!=='Skipped'
   ?`${localDate(expected.date).toLocaleDateString('en-US',{month:'short',day:'numeric'})} → ${localDate(x.date).toLocaleDateString('en-US',{month:'short',day:'numeric'})}`
   :localDate(expected.date).toLocaleDateString('en-US',{month:'short',day:'numeric'});
 const detail=row.rule
   ?`${escapeHTML(expected.category||row.rule.category||'')}${row.rule.kind==='pool'?' · Pool':''}`
   :escapeHTML(expected.category||'');
 return `<div class="audit-row ${row.statusClass}">
   <div class="audit-date">${dateText}</div>
   <div class="audit-main"><strong>${escapeHTML(expected.name)}</strong><div class="muted small">${detail}</div>${row.note?`<div class="audit-note">${escapeHTML(row.note)}</div>`:''}</div>
   <div class="audit-right"><strong class="${expected.type==='income'?'positive':''}">${amount===0?'':expected.type==='income'?'+':'-'}${money(amount)}</strong><span class="audit-status ${row.statusClass}">${row.status}</span></div>
 </div>`;
}
function auditExtraRowHTML(x){
 const status=x.status==='pending'?'Pending':x.status==='received'?'Received':x.status==='cleared'?'Cleared':x.status==='skipped'?'Skipped':'Upcoming';
 const cls=String(x.status||'upcoming').toLowerCase();
 return `<div class="audit-row ${cls}">
   <div class="audit-date">${localDate(x.forecastDate||x.date).toLocaleDateString('en-US',{month:'short',day:'numeric'})}</div>
   <div class="audit-main"><strong>${escapeHTML(x.name||'Item')}</strong><div class="muted small">${escapeHTML(x.category||'Other')} · ${escapeHTML((x.kind||'one-time').replaceAll('_',' '))}</div></div>
   <div class="audit-right"><strong class="${x.type==='income'?'positive':''}">${x.type==='income'?'+':'-'}${money(x.amount)}</strong><span class="audit-status ${cls}">${status}</span></div>
 </div>`;
}
function renderAudit(){
 const buckets=monthBuckets(FORECAST_MONTHS);
 if(!buckets.length)return;
 if(!auditMonthKey||!buckets.some(m=>m.key===auditMonthKey))auditMonthKey=buckets[0].key;
 const select=$('auditMonthSelect');
 select.innerHTML=buckets.map(m=>`<option value="${m.key}" ${m.key===auditMonthKey?'selected':''}>${m.longLabel}</option>`).join('');
 const m=buckets.find(x=>x.key===auditMonthKey)||buckets[0],first=m.key===buckets[0].key;
 const pending=m.items.filter(x=>x.type!=='income'&&x.status==='pending').reduce((sum,x)=>sum+Math.abs(+x.amount||0),0);
 const remaining=m.items.filter(x=>x.type!=='income'&&x.status!=='pending').reduce((sum,x)=>sum+Math.abs(+x.amount||0),0);
 const tie=Math.round((m.opening+m.income-m.expenses)*100)===Math.round(m.ending*100);
 $('auditMath').innerHTML=`<div class="audit-math-grid">
   <div><span>Start</span><strong>${money(m.opening)}</strong></div>
   <div><span>Income</span><strong class="positive">+${money(m.income)}</strong></div>
   <div><span>Outflow</span><strong>-${money(m.expenses)}</strong></div>
   <div><span>End</span><strong class="${m.ending<0?'negative':''}">${money(m.ending)}</strong></div>
 </div>
 <div class="audit-outflow-grid"><div><span>Pending</span><strong>${money(pending)}</strong></div><div><span>Upcoming</span><strong>${money(remaining)}</strong></div></div>`;

 const {start,end}=auditMonthRange(m.key),checkpointISO=state.balance.updatedAt?isoDate(new Date(state.balance.updatedAt)):todayISO();
 const expectedBills=Finance.genBillOccurrences(state,start,end),expectedIncome=Finance.genIncomeOccurrences(state,start,end);
 const projectedRows=projectedItems(FORECAST_MONTHS);
 const billRows=expectedBills.map(x=>auditOccurrenceRow(x,checkpointISO,projectedRows));
 const incomeRows=expectedIncome.map(x=>auditOccurrenceRow(x,checkpointISO,projectedRows));
 const allRows=[...billRows,...incomeRows],missing=allRows.filter(x=>!x.accounted),checkpointOnly=allRows.filter(x=>x.status==='Before balance update');
 const accounted=allRows.length-missing.length;
 const coverageOK=missing.length===0&&tie;
 $('auditCoverage').innerHTML=`<div class="audit-coverage ${coverageOK?'ok':'warn'}">
   <div><span>Recurring</span><strong>${accounted} / ${allRows.length}</strong></div>
   <div><span>Missing</span><strong>${missing.length}</strong></div>
   <div><span>Before balance update</span><strong>${checkpointOnly.length}</strong></div>
   <div><span>Totals</span><strong>${tie?'Match':'Mismatch'}</strong></div>
   ${coverageOK?'':'<p>Check missing entries or mismatched totals.</p>'}
 </div>`;
 $('auditBillsCount').textContent=`${billRows.filter(x=>x.accounted).length}/${billRows.length}`;
 $('auditIncomeCount').textContent=`${incomeRows.filter(x=>x.accounted).length}/${incomeRows.length}`;
 $('auditBillsList').innerHTML=billRows.length?billRows.map(auditRowHTML).join(''):'<div class="empty-planning">No bills</div>';
 $('auditIncomeList').innerHTML=incomeRows.length?incomeRows.map(auditRowHTML).join(''):'<div class="empty-planning">No income</div>';

 const recurringIds=new Set([...expectedBills,...expectedIncome].map(x=>x.id));
 const recurringRuleIds=new Set([...expectedBills,...expectedIncome].map(x=>x.ruleId));
 const extras=m.items.filter(x=>{
   if(recurringIds.has(x.id))return false;
   // Only true recurring occurrences/overrides belong in the recurring sections.
   // Catch-up/extra items intentionally use relatedRuleId to identify their source
   // bill, but they are separate cash outflows and must remain visible here.
   if(x.ruleId&&recurringRuleIds.has(x.ruleId))return false;
   if(x.overrideRuleId&&recurringRuleIds.has(x.overrideRuleId))return false;
   return true;
 });
 $('auditExtrasCount').textContent=`${extras.length} item${extras.length===1?'':'s'}`;
 $('auditExtrasList').innerHTML=extras.length?extras.map(auditExtraRowHTML).join(''):'<div class="empty-planning">No extras</div>';
}

function renderPlan(){
 document.querySelectorAll('.plan-tab').forEach(b=>{
   const active=b.dataset.planPane===currentPlanPane;
   b.classList.toggle('active',active);b.setAttribute('aria-selected',String(active));
 });
 document.querySelectorAll('.plan-pane').forEach(p=>p.classList.toggle('hidden',p.id!==currentPlanPane));
 if(currentPlanPane==='auditPane')renderAudit();
 const sortedBills=[...state.bills].filter(b=>b.active!==false).sort((a,b)=>{
   const rank=x=>x.schedule==='monthly_day'?(x.day||99):x.schedule==='second_monday'?8:50;
   return rank(a)-rank(b)||a.name.localeCompare(b.name);
 });
 $('billsList').innerHTML=sortedBills.length?sortedBills.map(b=>`
  <div class="list-row" data-rule-id="${b.id}">
   <div>${b.schedule==='monthly_day'?`${b.day}${ordinal(b.day)}`:b.schedule==='biweekly'?'2 weeks':'2nd Mon'}</div>
   <div><strong>${escapeHTML(b.name)}</strong><div class="muted small">${escapeHTML(b.category)}${b.kind==='pool'?' · Pool':''}</div>${b.paymentUrl?`<a class="bill-site-link" href="${escapeHTML(b.paymentUrl)}" target="_blank" rel="noopener noreferrer" data-bill-site>Website ↗</a>`:''}</div>
   <div class="amt">${money(b.amount)}</div>
  </div>`).join(''):'<p class="muted">No bills</p>';
 const activeIncome=(state.incomeRules||[]).filter(r=>r.active!==false);
 $('incomeList').innerHTML=activeIncome.length?activeIncome.map(r=>`
  <div class="list-row" data-income-id="${r.id}">
   <div>${r.schedule==='twice_monthly'?Finance.payDays(r).join(' / '):r.schedule==='biweekly'?'2 weeks':'2nd Mon'}</div>
   <div><strong>${escapeHTML(r.name)}</strong></div>
   <div class="amt">${money(r.amount)}</div>
  </div>`).join(''):'<p class="muted">No income</p>';
 document.querySelectorAll('[data-rule-id]').forEach(el=>el.addEventListener('click',()=>openRuleDialog(el.dataset.ruleId)));
 document.querySelectorAll('[data-bill-site]').forEach(el=>el.addEventListener('click',e=>e.stopPropagation()));
 document.querySelectorAll('[data-income-id]').forEach(el=>el.addEventListener('click',()=>openIncomeDialog(el.dataset.incomeId)));
}
function ordinal(n){const s=['th','st','nd','rd'],v=n%100;return (s[(v-20)%10]||s[v]||s[0])}
function renderReports(){
 const activity=(state.activity||[]).slice(0,40);
 $('recentActivity').innerHTML=activity.length?activity.map((a,i)=>`
   <div class="activity-row${i&&isoDate(new Date(a.at))!==isoDate(new Date(activity[i-1].at))?' new-day':''}">
     <div class="activity-time">${new Date(a.at).toLocaleDateString('en-US',{month:'short',day:'numeric'})}<br>${new Date(a.at).toLocaleTimeString('en-US',{hour:'numeric',minute:'2-digit'})}</div>
     <div class="activity-main"><strong>${escapeHTML(legacyActivityTitle(a.action))}</strong>${a.detail?`<div class="activity-detail">${escapeHTML(a.detail)}</div>`:''}</div>
   </div>`).join(''):'<p class="muted">No activity</p>';
 const undo=currentUndo();
 $('undoLastActionBtn').disabled=!undo;
 $('undoLastActionBtn').textContent=undo?`Undo (${undoStack.length})`:'Undo';
 $('undoLastActionBtn').title=undo?`Undo: ${undo.label}. ${undoStack.length} reversible action${undoStack.length===1?'':'s'} available this session.`:'Nothing to undo in this session';

 $('balanceHistory').innerHTML=(state.balanceHistory||[]).slice().reverse().map(h=>`<div class="history-row"><div>${dstr(h.at)}</div><div class="muted small">${h.note||'Balance checkpoint'}</div><div class="amt">${money(h.amount)}</div></div>`).join('')||'<p class="muted">No balance history yet.</p>';
}
function daysSince(iso){return iso?Math.floor((Date.now()-new Date(iso).getTime())/86400000):null}
function renderSettings(){
 const last=state.backupMeta?.lastExportAt||null;
 const age=daysSince(last);
 $('backupStatus').innerHTML=`<div class="backup-status-grid">
   <div><div class="muted small">Last backup</div><strong>${last?stamp(last):'None'}</strong></div>
   <div class="backup-age ${age!==null&&age>=14?'backup-warning':''}">${last?(age===0?'Today':`${age} day${age===1?'':'s'} ago`):'Backup recommended'}</div>
 </div>${age!==null&&age>=14?'<div class="muted small backup-warning" style="margin-top:8px">Backup recommended</div>':''}`;
 const floor=minBalanceFloor();
 const floorInput=$('minimumBalanceInput');
 if(document.activeElement!==floorInput)floorInput.value=String(floor);
 $('appVersion').textContent=`v${APP_VERSION}`;
 const engineEl=$('engineVersion');
 if(engineEl)engineEl.textContent=`v${Finance?.VERSION||'—'} · ${financeRuntimeStatus.ok?'Verified':'Not verified'}`;
 const engineDetail=$('engineDetail');
 if(engineDetail)engineDetail.textContent=financeRuntimeStatus.ok?'':financeRuntimeStatus.detail;
 const pill=$('updateStatus'), detail=$('updateDetail'), apply=$('applyUpdateBtn');
 pill.className='update-pill';
 if(updateInfo.status==='available'){
   pill.textContent=`v${updateInfo.latest} available`;pill.classList.add('available');
   detail.textContent='';
   apply.classList.remove('hidden');
 }else if(updateInfo.status==='ok'){
   pill.textContent='Up to date';pill.classList.add('ok');
   detail.textContent=`Checked ${new Date(updateInfo.checkedAt).toLocaleTimeString('en-US',{hour:'numeric',minute:'2-digit'})}.`;
   apply.classList.add('hidden');
 }else if(updateInfo.status==='error'){
   pill.textContent='Check unavailable';pill.classList.add('error');
   detail.textContent='Try again when online.';
   apply.classList.add('hidden');
 }else{
   pill.textContent='Checking…';
   detail.textContent='';
   apply.classList.add('hidden');
 }
}
function renderAll(){
 const setup=!state;
 $('setupView').classList.toggle('hidden',!setup);
 $('dashboardView').classList.toggle('hidden',setup||currentView!=='dashboardView');
 $('planView').classList.toggle('hidden',setup||currentView!=='planView');
 $('reportsView').classList.toggle('hidden',setup||currentView!=='reportsView');
 $('settingsView').classList.toggle('hidden',setup||currentView!=='settingsView');
 document.querySelector('.bottomnav').classList.toggle('hidden',setup);
 $('backupBtn').classList.toggle('hidden',setup);
 if(!state)return;
 fillCategorySelects();
 renderDashboard();renderPlan();renderReports();renderSettings();
}
function fillCategorySelects(){
 const opts=state.categories.map(c=>`<option>${c}</option>`).join('');
 ['extraCategory','ruleCategory','itemCategory'].forEach(id=>$(id).innerHTML=opts);
}
let currentView='dashboardView';
document.querySelectorAll('.bottomnav button').forEach(b=>b.addEventListener('click',()=>{
 currentView=b.dataset.view;document.querySelectorAll('.bottomnav button').forEach(x=>x.classList.toggle('active',x===b));renderAll();
 if(currentView==='settingsView' && (!updateInfo.checkedAt || Date.now()-new Date(updateInfo.checkedAt).getTime()>15*60000))checkForUpdate();
}));

document.querySelectorAll('.plan-tab').forEach(b=>b.addEventListener('click',()=>{
 currentPlanPane=b.dataset.planPane||'auditPane';renderPlan();
}));

$('auditMonthSelect').addEventListener('change',()=>{
 auditMonthKey=$('auditMonthSelect').value;renderAudit();
});


onWrite('saveMinimumBalanceBtn','click',async()=>{
 const value=+$('minimumBalanceInput').value;
 if(!Number.isFinite(value)||value<0){alert('Enter a minimum balance of $0 or more.');return}
 await commitAction('Minimum balance updated',money(value),async()=>{
   state.preferences=state.preferences||{};state.preferences.minimumBalance=Math.round(value*100)/100;
 });
});

function cardAction(id,action){
 const el=$(id);
 el.addEventListener('click',action);
 el.addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();action()}});
}
cardAction('pendingCard',()=>{
 const rows=state.manualItems.filter(x=>x.type!=='income'&&x.status==='pending').sort((a,b)=>a.date.localeCompare(b.date));
 $('monthDetailTitle').textContent='Pending · '+money(Finance.pendingTotal(state));
 $('monthDetailSub').textContent=rows.length===1?'1 payment':rows.length+' payments';
 $('monthDetailMath').classList.add('hidden');
 $('monthDetailItems').innerHTML=rows.length?rows.map(x=>cashItemHTML(x,{showAfter:false})).join(''):'<p>No pending payments</p>';
 $('monthDetailItems').querySelectorAll('.month-cash-item').forEach(el=>{
   el.tabIndex=0;el.setAttribute('role','button');
   el.onclick=()=>{$('monthDetailDialog').close();openItemDialog(el.dataset.id)};
   el.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();el.click()}};
 });
 $('monthDetailDialog').showModal();focusDialogTitle('monthDetailTitle');
});
cardAction('lowCard',()=>{
 const p=projection(),months=monthBuckets();
 const m=months.find(x=>x.key===Finance.monthKey(p.lowDate))||months[0];
 const header=document.querySelector(`[data-toggle-month="${m.key}"]`);
 if(!openMonths.has(m.key))header.click();
 const low=monthlyLow(m);
 const target=[...header.nextElementSibling.querySelectorAll('.month-cash-item')].find(el=>el.dataset.id===low.entry?.id)||header;
 target.tabIndex=target===header?0:-1;
 target.focus({preventScroll:true});target.scrollIntoView({block:'center'});
 target.classList.add('low-target');setTimeout(()=>target.classList.remove('low-target'),2500);
});
$('closeMonthDetailBtn').addEventListener('click',()=>{$('monthDetailDialog').close();activeMonthKey=null});

function itemMonth(x){return (x.overrideMonth||x.date||'').slice(0,7)}
function recurringRuleForItem(item){
 if(!item) return null;
 const id=item.ruleId||item.overrideRuleId||item.relatedRuleId;
 if(!id) return null;
 return item.type==='income' ? state.incomeRules.find(x=>x.id===id) : state.bills.find(x=>x.id===id);
}
function findProjectedItem(id){return projectedItems(FORECAST_MONTHS).find(x=>x.id===id)||(state.manualItems||[]).find(x=>x.id===id)}
function findOccurrenceOverride(item){
 const rid=item.ruleId||item.overrideRuleId;
 if(!rid) return null;
 const rule=recurringRuleForItem(item);
 const multi=!!rule&&['biweekly','twice_monthly'].includes(rule.schedule);
 const month=item.overrideMonth||item.date.slice(0,7);
 return (state.manualItems||[]).find(x=>{
   if(x.overrideRuleId!==rid)return false;
   const sourceDate=x.overrideOccurrenceDate||x.originalOccurrenceDate||x.date;
   if(sourceDate===item.date)return true;
   // Legacy month-only matching remains only for one-occurrence-per-month rules.
   return !multi&&(x.overrideMonth||x.date.slice(0,7))===month;
 })||null;
}
function materializeOccurrence(item){
 if(!item.generated){
   // projectedItems() returns copies. Always resolve a manual occurrence back to
   // the stored IndexedDB state record before editing it, otherwise the UI can
   // appear to save a change that disappears on the next render.
   const stored=(state.manualItems||[]).find(x=>x.id===item.id)||item;
   if(stored.overrideRuleId&&!stored.overrideMonth)stored.overrideMonth=stored.date.slice(0,7);
   return stored;
 }
 const existing=findOccurrenceOverride(item);
 if(existing)return existing;
 const manual={...item,id:uid(),generated:false,overrideRuleId:item.ruleId,overrideRuleName:item.name,overrideMonth:item.date.slice(0,7),overrideOccurrenceDate:item.date,reconciled:false};
 delete manual.ruleId;
 state.manualItems.push(manual);
 return manual;
}
function setItemStatusOptions(item){
 if(item.type==='income'){
   $('itemStatus').innerHTML='<option value="upcoming">Upcoming</option><option value="received">Received</option><option value="skipped">Skipped</option>';
 }else{
   $('itemStatus').innerHTML='<option value="upcoming">Upcoming</option><option value="pending">Pending</option><option value="cleared">Cleared</option>';
 }
}
function focusDialogTitle(id){
 requestAnimationFrame(()=>{
   const el=$(id);
   if(el){try{el.focus({preventScroll:true})}catch(_){el.focus()}}
 });
}
function canDeleteItem(item){
 if(!item || item.generated)return false;
 if(item.overrideRuleId)return false;
 return ['catchup','extra','reconciliation','savings_transfer'].includes(item.kind)||!item.relatedRuleId;
}
function canRenameItem(item){return !!item&&!item.generated&&['extra','catchup'].includes(item.kind)}
function itemContextText(item,rule){
 if(item.kind==='catchup')return rule?`Extra · ${rule.name}`:'Extra';
 if(item.kind==='reconciliation')return 'Balance adjustment';
 if(item.kind==='savings_transfer')return 'Savings transfer';
 if(item.overrideRuleId||item.ruleId||item.generated)return rule?`This entry only · Default ${money(rule.amount)}`:'This entry only';
 return '';
}
function openItemDialog(id){
 const item=findProjectedItem(id);if(!item)return;
 activeItem=item;
 const rule=recurringRuleForItem(item);
 $('itemDialogTitle').textContent=item.name;
 $('itemTypeSummary').innerHTML=entryTags(item);
 const renameable=canRenameItem(item);
 $('itemNameLabel').classList.toggle('hidden',!renameable);
 $('itemName').value=renameable?(item.name||''):'';
 $('itemAmount').value=(+item.amount||0).toFixed(2);
 $('itemDate').value=item.date;
 $('itemCategory').value=item.category||'Other';
 setItemStatusOptions(item);
 $('itemStatus').value=item.status==='skipped'?'upcoming':(item.status||'upcoming');
 const isPool=item.kind==='pool';
 $('itemAmountLabel').childNodes[0].nodeValue=isPool?'Remaining ':'Amount ';
 $('itemRuleNote').textContent=itemContextText(item,rule);
 const directRecurringId=item.ruleId||item.overrideRuleId;
 $('skipMonthBtn').textContent=item.type==='income'?'Skip deposit':'Skip payment';
 $('editRecurringFromItemBtn').classList.toggle('hidden',!directRecurringId);
 $('editRecurringFromItemBtn').textContent=item.type==='income'?'Edit recurring income':'Edit recurring bill';
 $('addCatchupBtn').classList.toggle('hidden',item.type==='income');
 $('skipMonthBtn').classList.toggle('hidden',!directRecurringId);
 $('deleteItemBtn').classList.toggle('hidden',!canDeleteItem(item));
 $('itemDialog').showModal();focusDialogTitle('itemDialogTitle');
}
$('closeItemBtn').addEventListener('click',()=>{$('itemDialog').close();activeItem=null});
onWrite('itemForm','submit',async e=>{
 e.preventDefault();if(!activeItem)return;
 const before={...activeItem};
 const next={...before,
   name:canRenameItem(activeItem)?($('itemName').value.trim()||before.name):before.name,
   amount:Math.abs(+$('itemAmount').value||0),
   date:$('itemDate').value,
   category:$('itemCategory').value,
   status:$('itemStatus').value
 };
 const parts=changedParts(before,next,before.type);
 const label=itemHistoryLabel(before,next);
 await commitAction(label,parts.length?parts.join(' · '):`${next.name} · no financial values changed`,async()=>{
   const m=materializeOccurrence(activeItem);
   if(canRenameItem(m))m.name=next.name;
   m.amount=next.amount;
   m.date=next.date;
   m.category=next.category;
   m.status=next.status;
   m.clearedAt=(m.status==='cleared'||m.status==='received')?nowISO():null;
   m.reconciled=false;
 });
 $('itemDialog').close();activeItem=null;
});
onWrite('skipMonthBtn','click',async()=>{
 if(!activeItem)return;
 const rule=recurringRuleForItem(activeItem);if(!rule)return;
 if(!confirm(`Skip ${activeItem.name} this time only?`))return;
 const name=activeItem.name;
 await commitAction(`${name} skipped`,`${shortDate(activeItem.date)} occurrence · future recurrence unchanged`,async()=>{
   const m=materializeOccurrence(activeItem);
   m.originalAmount=m.originalAmount||m.amount;
   m.amount=0;m.status='skipped';m.clearedAt=null;m.reconciled=true;
 });
 $('itemDialog').close();activeItem=null;
});
onWrite('deleteItemBtn','click',async()=>{
 if(!activeItem||!canDeleteItem(activeItem))return;
 const name=activeItem.name;
 if(!confirm(`Delete “${name}”?`))return;
 await commitAction(`${name} deleted`,'One-time/manual entry removed',async()=>{
   state.manualItems=(state.manualItems||[]).filter(x=>x.id!==activeItem.id);
 });
 $('itemDialog').close();activeItem=null;
});
$('editRecurringFromItemBtn').addEventListener('click',()=>{
 if(!activeItem)return;
 const id=activeItem.ruleId||activeItem.overrideRuleId;
 const type=activeItem.type;
 $('itemDialog').close();
 if(type==='income')openIncomeDialog(id);else openRuleDialog(id);
});
$('addCatchupBtn').addEventListener('click',()=>{
 if(!activeItem)return;
 const rid=activeItem.ruleId||activeItem.overrideRuleId||activeItem.relatedRuleId||null;
 extraRelatedRuleId=rid;
 $('extraForm').reset();
 $('extraDialogTitle').textContent='Add extra';
 $('extraName').value=`${activeItem.name} – Catch-up`;
 $('extraDate').value=activeItem.date||todayISO();
 $('extraCategory').value=activeItem.category||'Other';
 $('extraStatus').value='upcoming';
 $('itemDialog').close();$('extraDialog').showModal();focusDialogTitle('extraDialogTitle');
});

$('updateBalanceBtn').addEventListener('click',()=>{
 balanceAllocationDraft={};
 $('newBalanceInput').value='';
 $('reconcilePreview').classList.add('hidden');
 $('poolAllocationBox').classList.add('hidden');
 $('poolAllocationBox').innerHTML='';
 $('balanceDialog').showModal();focusDialogTitle('balanceDialogTitle');
});
function reconcileDelta(newBal){
 const events=(state.manualItems||[]).filter(x=>(x.status==='cleared'||x.status==='received')&&!x.reconciled);
 let expected=+state.balance.amount;
 for(const x of events)expected+=x.type==='income'?+x.amount:-Math.abs(+x.amount);
 return {events,expected,diff:+(newBal-expected).toFixed(2)};
}
function reconcileMatches(diff){
 return Finance.reconciliationCandidates(state,diff,todayISO(),3);
}
function reconcileMatchText(matches){
 if(!matches.length)return '';
 const group=matches[0];
 return group.map(x=>`${x.name} ${money(x.amount)}`).join(' + ');
}
function poolShortName(item){
 const raw=String(item?.name||item?.category||'Spending pool');
 return raw.split(' – ')[0].split(' - ')[0].trim()||'Spending pool';
}
function balancePoolCandidates(){
 return Finance.availableSpendingPools(state);
}
function balanceAllocationPlan(diff){
 const decrease=Math.max(0,-Number(diff||0));
 const byId={};
 let total=0;
 for(const pool of balancePoolCandidates()){
   const raw=Number(balanceAllocationDraft[pool.id]||0);
   const amount=Number.isFinite(raw)?Math.max(0,Math.round(raw*100)/100):0;
   byId[pool.id]=amount;total+=amount;
 }
 total=Math.round(total*100)/100;
 const misc=Math.round((decrease-total)*100)/100;
 return {decrease,total,misc,byId,valid:total<=decrease+0.009};
}
function renderBalanceAllocationInputs(diff){
 const box=$('poolAllocationBox'),pools=balancePoolCandidates();
 if(!(diff<-.009)||!pools.length){
   box.classList.add('hidden');box.innerHTML='';return;
 }
 const decrease=Math.abs(diff);
 box.classList.remove('hidden');
 box.innerHTML=`<div class="pool-allocation-head"><strong>Spending pools</strong><span>${money(decrease)}</span></div>
   <div class="pool-allocation-list">${pools.map(pool=>`
     <div class="pool-allocation-row">
       <div class="pool-allocation-name"><strong>${escapeHTML(poolShortName(pool))}</strong><span>${escapeHTML(pool.name)} · ${money(pool.amount)} remaining</span></div>
       <input class="pool-allocation-input" data-pool-id="${pool.id}" type="number" min="0" max="${Math.min(+pool.amount||0,decrease).toFixed(2)}" step="0.01" inputmode="decimal" placeholder="$0.00" value="${balanceAllocationDraft[pool.id]||''}" aria-label="Amount spent from ${escapeHTML(poolShortName(pool))}" />
     </div>`).join('')}</div>
   <div id="poolAllocationSummary" class="pool-allocation-summary"></div>`;
 updateBalanceAllocationSummary(diff);
}
function updateBalanceAllocationSummary(diff){
 const summary=$('poolAllocationSummary');if(!summary)return;
 const plan=balanceAllocationPlan(diff);
 summary.innerHTML=`<span>Allocated</span><strong>${money(plan.total)}</strong>
   <span class="misc-label">Misc Daily</span><strong class="${plan.valid?'':'invalid'}">${money(Math.max(0,plan.misc))}</strong>
   ${plan.valid?'':`<span class="invalid">Allocation exceeds</span><strong class="invalid">${money(Math.abs(plan.misc))} over</strong>`}`;
}
function readRoundedBalanceInput(){
 const raw=String($('newBalanceInput').value||'').trim();
 if(!raw)return null;
 const n=Number(raw);
 if(!Number.isFinite(n))return null;
 return n;
}
function renderBalanceReconcilePreview({rebuildPools=false}={}){
 const newBal=readRoundedBalanceInput();if(newBal===null){
   $('reconcilePreview').classList.add('hidden');
   $('poolAllocationBox').classList.add('hidden');return;
 }
 const {expected,diff}=reconcileDelta(newBal);
 if(rebuildPools)renderBalanceAllocationInputs(diff);
 const plan=balanceAllocationPlan(diff);
 const residualDiff=diff<0?+(diff+plan.total).toFixed(2):diff;
 const large=Math.abs(residualDiff)>=500,matches=plan.valid?reconcileMatches(residualDiff):[],matchText=reconcileMatchText(matches);
 $('reconcilePreview').classList.remove('hidden');
 const disposition=diff>0?`Uncategorized credit · ${money(diff)}`:diff<0&&!$('poolAllocationSummary')?`Misc Daily · ${money(-diff)}`:'';
 $('reconcilePreview').innerHTML=`Expected balance: <strong>${money(expected)}</strong><br>Difference: <strong class="${diff<0?'negative':diff>0?'positive':''}">${money(diff)}</strong>${disposition?`<br><span class="muted">${disposition}</span>`:''}${!plan.valid?'<div class="reconcile-warning">Pool allocations cannot exceed the bank-balance decrease.</div>':matchText?`<div class="reconcile-warning">Possible match: <strong>${escapeHTML(matchText)}</strong>. Resolve the matching item${matches[0].length===1?'':'s'} first to avoid counting the same money twice.</div>`:large?'<div class="reconcile-warning">Large difference. Check cleared payments and deposits.</div>':''}`;
 updateBalanceAllocationSummary(diff);
}
$('newBalanceInput').addEventListener('input',()=>{
 balanceAllocationDraft={};
 if(!String($('newBalanceInput').value||'').trim()){
   $('reconcilePreview').classList.add('hidden');
   $('poolAllocationBox').classList.add('hidden');
   $('poolAllocationBox').innerHTML='';
   return;
 }
 renderBalanceReconcilePreview({rebuildPools:true});
});
$('poolAllocationBox').addEventListener('input',e=>{
 const input=e.target.closest('.pool-allocation-input');if(!input)return;
 const n=Number(input.value);
 balanceAllocationDraft[input.dataset.poolId]=Number.isFinite(n)?Math.max(0,n):0;
 renderBalanceReconcilePreview();
});
onWrite('balanceForm','submit',async e=>{
 e.preventDefault();
 const newBal=readRoundedBalanceInput();if(newBal===null)return;
 if(!Number.isInteger(newBal)||Math.abs(newBal%10)>0.0001){alert('Enter the bank balance rounded to the nearest $10 (for example, 1430).');return}
 const preview=reconcileDelta(newBal);
 const plan=balanceAllocationPlan(preview.diff);
 if(!plan.valid){alert('Pool allocations cannot exceed the bank-balance decrease.');return}
 const pools=balancePoolCandidates();
 for(const pool of pools){
   const amount=plan.byId[pool.id]||0;
   if(amount>(+pool.amount||0)+0.009){alert(`${poolShortName(pool)} allocation cannot exceed ${money(pool.amount)} remaining.`);return}
 }
 const residualDiff=preview.diff<0?+(preview.diff+plan.total).toFixed(2):preview.diff;
 const matches=reconcileMatches(residualDiff),matchText=reconcileMatchText(matches);
 if(matchText && !confirm(`The unallocated balance difference exactly matches unresolved cash flow: ${matchText}. Saving now will create a reconciliation entry while leaving those items unresolved, which can double-count the money. Continue anyway?`))return;
 if(!matchText && Math.abs(residualDiff)>=500 && !confirm(`Large unallocated balance difference: ${money(residualDiff)}. Verify received and cleared items first. Save anyway?`))return;
 const oldBal=+state.balance.amount;
 const allocLabels=pools.filter(x=>(plan.byId[x.id]||0)>=.01).map(x=>`${poolShortName(x)} ${money(plan.byId[x.id])}`);
 const detailParts=[`${money(oldBal)} → ${money(newBal)}`,...allocLabels];
 if(residualDiff<-.009)detailParts.push(`Misc ${money(Math.abs(residualDiff))}`);
 if(residualDiff>.009)detailParts.push(`Credit ${money(residualDiff)}`);
 await commitAction('Balance reconciled',detailParts.join(' · '),async()=>{
   // Preserve recurring obligations/income crossed by the new checkpoint first.
   materializeDueRecurringItems(todayISO());
   const {events,diff}=reconcileDelta(newBal);
   events.forEach(x=>x.reconciled=true);

   let allocated=0;
   for(const pool of pools){
     const amount=Math.round((plan.byId[pool.id]||0)*100)/100;
     if(amount<.01)continue;
     const occurrence=materializeOccurrence(pool);
     const remaining=Math.max(0,Math.round((Math.abs(+occurrence.amount||0)-amount)*100)/100);
     occurrence.amount=remaining;
     if(remaining<.01){
       occurrence.amount=0;occurrence.status='cleared';occurrence.clearedAt=nowISO();occurrence.reconciled=true;
     }else{
       occurrence.clearedAt=null;
       if(occurrence.status==='cleared'||occurrence.status==='skipped')occurrence.status='upcoming';
     }
     state.manualItems.push({
       id:uid(),type:'expense',kind:'pool_spend',
       name:`${poolShortName(pool)} spend`,category:pool.category||'Other',amount,
       date:todayISO(),status:'cleared',clearedAt:nowISO(),reconciled:true,generated:false,
       relatedPoolId:occurrence.id,sourcePoolName:pool.name
     });
     allocated+=amount;
   }

   const finalResidual=diff<0?+(diff+allocated).toFixed(2):diff;
   if(Math.abs(finalResidual)>=0.01){
     state.manualItems.push({
       id:uid(),type:finalResidual<0?'expense':'income',kind:'reconciliation',
       name:finalResidual<0?'Misc Daily':'Uncategorized Credit',
       category:finalResidual<0?'Miscellaneous':'Other',amount:Math.abs(finalResidual),date:todayISO(),
       status:finalResidual<0?'cleared':'received',clearedAt:nowISO(),reconciled:true,generated:false
     });
   }
   state.balance={amount:newBal,updatedAt:nowISO()};
   const noteParts=['Daily balance update',...allocLabels];
   if(finalResidual<-.009)noteParts.push(`Misc ${money(Math.abs(finalResidual))}`);
   state.balanceHistory.push({at:state.balance.updatedAt,amount:newBal,note:noteParts.join(' · ')});
 });
 balanceAllocationDraft={};
 $('balanceDialog').close();
});

$('addExtraBtn').addEventListener('click',()=>{
 extraRelatedRuleId=null;$('extraDialogTitle').textContent='Add extra';$('extraForm').reset();$('extraDate').value=todayISO();$('extraDialog').showModal();focusDialogTitle('extraDialogTitle');
});
onWrite('extraForm','submit',async e=>{
 e.preventDefault();
 const status=$('extraStatus').value;
 const name=$('extraName').value.trim();
 const kind=extraRelatedRuleId?'catchup':'extra';
 const extraAmount=Math.abs(+$('extraAmount').value||0),extraDate=$('extraDate').value,extraCategory=$('extraCategory').value;
 await commitAction(kind==='catchup'?`${name} catch-up added`:`${name} added`,`${money(extraAmount)} · ${shortDate(extraDate)} · ${extraCategory} · ${friendlyStatus(status)}`,async()=>{
   state.manualItems.push({id:uid(),type:'expense',kind,name,amount:extraAmount,date:extraDate,category:extraCategory,status,relatedRuleId:extraRelatedRuleId||null,clearedAt:status==='cleared'?nowISO():null,reconciled:false,generated:false});
 });
 $('extraDialog').close();e.target.reset();extraRelatedRuleId=null;
});

$('addBillBtn').addEventListener('click',()=>openRuleDialog(null));
function openRuleDialog(id=null){
 editingRuleId=id;$('ruleForm').reset();
 const r=id?state.bills.find(x=>x.id===id):null;
 $('ruleDialogTitle').textContent=r?'Edit bill':'Add bill';
 $('removeRecurringBtn').classList.toggle('hidden',!r);
 if(r){
   $('ruleName').value=r.name;$('ruleAmount').value=r.amount;$('ruleCategory').value=r.category||'Other';
   $('ruleKind').value=r.kind||'bill';$('ruleSchedule').value=r.schedule||'monthly_day';
   $('ruleDay').value=r.day||'';$('ruleAnchor').value=r.anchor||'';$('rulePaymentUrl').value=r.paymentUrl||'';
 }else{$('ruleSchedule').value='monthly_day';$('rulePaymentUrl').value='';}
 toggleRuleFields();$('ruleDialog').showModal();focusDialogTitle('ruleDialogTitle');
}
$('ruleSchedule').addEventListener('change',toggleRuleFields);
function toggleRuleFields(){
 const s=$('ruleSchedule').value;
 $('dayField').classList.toggle('hidden',s!=='monthly_day');
 $('anchorField').classList.toggle('hidden',s!=='biweekly');
}
function normalizePaymentUrl(raw){
 const value=String(raw||'').trim();
 if(!value)return '';
 const candidate=/^[a-z][a-z0-9+.-]*:\/\//i.test(value)?value:`https://${value}`;
 try{
   const url=new URL(candidate);
   if(url.protocol!=='https:'||!url.hostname)throw new Error('invalid');
   return url.href;
 }catch{return null}
}
onWrite('ruleForm','submit',async e=>{
 e.preventDefault();
 const paymentUrl=normalizePaymentUrl($('rulePaymentUrl').value);
 if(paymentUrl===null){alert('Enter a secure HTTPS website, or leave Payment Website blank.');return}
 const existing=editingRuleId?state.bills.find(x=>x.id===editingRuleId):null;
 const values={name:$('ruleName').value.trim(),amount:+$('ruleAmount').value,category:$('ruleCategory').value,kind:$('ruleKind').value,schedule:$('ruleSchedule').value,day:+$('ruleDay').value||null,anchor:$('ruleAnchor').value||null,paymentUrl,active:existing?existing.active!==false:true};
 let label,detail;
 if(existing){
   const parts=[];
   if(existing.name!==values.name)parts.push(`Name “${existing.name}” → “${values.name}”`);
   if(Finance.cents(existing.amount)!==Finance.cents(values.amount))parts.push(`${money(existing.amount)} → ${money(values.amount)}`);
   if(existing.category!==values.category)parts.push(`${existing.category} → ${values.category}`);
   if(existing.kind!==values.kind)parts.push(`${existing.kind==='pool'?'Spending pool':'Recurring bill'} → ${values.kind==='pool'?'Spending pool':'Recurring bill'}`);
   if(existing.schedule!==values.schedule||existing.day!==values.day||existing.anchor!==values.anchor)parts.push(`${scheduleText(existing)} → ${scheduleText(values)}`);
   label=`${values.name} recurring bill updated`;detail=parts.length?parts.join(' · '):'No financial values changed';
 }else{label=`${values.name} recurring bill added`;detail=`${money(values.amount)} · ${scheduleText(values)} · ${values.category}`}
 await commitAction(label,detail,async()=>{
   if(editingRuleId){const r=state.bills.find(x=>x.id===editingRuleId);if(r)Object.assign(r,values)}
   else state.bills.push({id:uid(),...values});
 });
 $('ruleDialog').close();e.target.reset();editingRuleId=null;
});
onWrite('removeRecurringBtn','click',async()=>{
 if(!editingRuleId)return;
 const r=state.bills.find(x=>x.id===editingRuleId);if(!r)return;
 if(!confirm(`Remove “${r.name}” from recurring bills? Future repeats stop. History and existing entries stay.`))return;
 await commitAction(`${r.name} removed from recurring bills`,'Future recurring occurrences stopped; existing financial history preserved.',async()=>{r.active=false});
 $('ruleDialog').close();$('ruleForm').reset();editingRuleId=null;
});
$('addIncomeBtn').addEventListener('click',()=>openIncomeDialog(null));
function openIncomeDialog(id=null){
 editingIncomeId=id;$('incomeForm').reset();
 const r=id?state.incomeRules.find(x=>x.id===id):null;
 $('incomeDialogTitle').textContent=r?'Edit income':'Add income';
 $('removeIncomeBtn').classList.toggle('hidden',!r);
 if(r){$('incomeName').value=r.name;$('incomeAmount').value=r.amount;$('incomeSchedule').value=r.schedule;$('incomeAnchor').value=r.anchor||''}
 const days=Finance.payDays(r||{});
 $('firstPay').value=days[0];$('secondPay').value=days[1];
 toggleIncomeFields();
 $('incomeDialog').showModal();focusDialogTitle('incomeDialogTitle');
}
function toggleIncomeFields(){
 const twice=$('incomeSchedule').value==='twice_monthly',bi=$('incomeSchedule').value==='biweekly';
 $('incomeAnchorField').classList.toggle('hidden',!bi);
 $('incomeAnchor').disabled=!bi;$('incomeAnchor').required=bi;
 $('payDates').classList.toggle('hidden',!twice);
 $('firstPay').disabled=$('secondPay').disabled=!twice;
 const old=state.incomeRules.find(r=>r.id===editingIncomeId);
 $('payHint').textContent=old?.schedule==='twice_monthly'?'Date changes start next month.':'';
}
$('incomeSchedule').addEventListener('change',toggleIncomeFields);
onWrite('incomeForm','submit',async e=>{
 e.preventDefault();
 const existing=editingIncomeId?state.incomeRules.find(x=>x.id===editingIncomeId):null;
 const values={name:$('incomeName').value.trim(),amount:+$('incomeAmount').value,schedule:$('incomeSchedule').value,anchor:$('incomeAnchor').value||null,active:existing?existing.active!==false:true};
 if(values.schedule==='twice_monthly'){
   const days=[+$('firstPay').value,+$('secondPay').value];
   if(days[0]>=days[1]){alert('Choose a second day after the first.');return}
   if(existing?.schedule==='twice_monthly'){
     if(days.join()!==Finance.payDays(existing).join()){
       const now=new Date(), from=Finance.monthKey(new Date(now.getFullYear(),now.getMonth()+1,1));
       const conflict=state.manualItems.find(x=>x.overrideRuleId===existing.id&&
         (x.overrideOccurrenceDate||x.originalOccurrenceDate||x.date||'').slice(0,7)>=from);
       if(conflict){alert('Review the future override for '+dstr(conflict.date)+' before changing pay dates.');return}
       values.previousPayDays=Finance.payDays(existing,Finance.monthKey(now));
       values.payDaysFrom=from;values.payDays=days;
     }
   }else{values.payDays=days;values.payDaysFrom=null;values.previousPayDays=null}
 }
 let label,detail;
 if(existing){
   const parts=[];
   if(existing.name!==values.name)parts.push(`Name “${existing.name}” → “${values.name}”`);
   if(Finance.cents(existing.amount)!==Finance.cents(values.amount))parts.push(`${money(existing.amount)} → ${money(values.amount)}`);
   if(existing.schedule!==values.schedule||existing.anchor!==values.anchor||(values.payDays&&scheduleText(existing)!==scheduleText(values)))parts.push(`${scheduleText(existing)} → ${scheduleText(values)}`);
   label=`${values.name} income updated`;detail=parts.length?parts.join(' · '):'No financial values changed';
 }else{label=`${values.name} income added`;detail=`${money(values.amount)} · ${scheduleText(values)}`}
 await commitAction(label,detail,async()=>{
   if(editingIncomeId){const r=state.incomeRules.find(x=>x.id===editingIncomeId);if(r)Object.assign(r,values)}
   else state.incomeRules.push({id:uid(),...values});
 });
 $('incomeDialog').close();e.target.reset();editingIncomeId=null;
});
onWrite('removeIncomeBtn','click',async()=>{
 if(!editingIncomeId)return;
 const r=state.incomeRules.find(x=>x.id===editingIncomeId);if(!r)return;
 if(!confirm(`Remove “${r.name}” from recurring income? Future repeats stop. History and existing entries stay.`))return;
 await commitAction(`${r.name} removed from recurring income`,'Future recurring income occurrences stopped; existing financial history preserved.',async()=>{r.active=false});
 $('incomeDialog').close();$('incomeForm').reset();editingIncomeId=null;
});

async function importSeedFile(f){
 if(!f)return;
 try{
   let obj=JSON.parse(await f.text());
   if(!obj.categories)throw new Error('Not FlowMap private data');
   obj=normalizeStateInMemory(obj);
   state=obj;undoStack=[];logActivity('Private data imported',f.name);
   await idbSet('state',state);renderAll();showToast('Private data imported',false);
 }catch(err){alert('Could not import private data: '+err.message)}
}
$('seedImport').addEventListener('change',e=>importSeedFile(e.target.files[0]));
onWrite('startBlankBtn','click',async()=>{
 openMonths.clear();state=blankState();logActivity('Blank setup created','New local FlowMap data');await idbSet('state',state);renderAll();
});

async function deriveKey(pass,salt){
 const enc=new TextEncoder(), material=await crypto.subtle.importKey('raw',enc.encode(pass),'PBKDF2',false,['deriveKey']);
 return crypto.subtle.deriveKey({name:'PBKDF2',salt,iterations:150000,hash:'SHA-256'},material,{name:'AES-GCM',length:256},false,['encrypt','decrypt']);
}
function unb64(s){return Uint8Array.from(atob(s),c=>c.charCodeAt(0))}
// Encrypted exports use chunked encoding for large backups.
(()=>{
  'use strict';

  let pendingBackup=null;

  function safeB64(buf){
    const bytes=buf instanceof Uint8Array?buf:new Uint8Array(buf);
    const CHUNK=0x8000;
    let binary='';
    for(let i=0;i<bytes.length;i+=CHUNK){
      binary+=String.fromCharCode(...bytes.subarray(i,Math.min(i+CHUNK,bytes.length)));
    }
    return btoa(binary);
  }

  function ensureDialog(){
    let dialog=document.getElementById('backupReadyDialog');
    if(dialog)return dialog;

    dialog=document.createElement('dialog');
    dialog.id='backupReadyDialog';
    dialog.innerHTML=`
      <div class="dialog-shell">
        <h3 id="backupReadyTitle" tabindex="-1">Encrypted backup</h3>
        <p id="backupReadyText" class="muted"></p>
        <div id="backupReadyStatus" class="notice hidden"></div>
        <div class="dialog-actions">
          <button id="backupReadyCancel" type="button" class="secondary">Cancel</button>
          <button id="backupReadySave" type="button">Save backup</button>
        </div>
        <a id="backupReadyFallback" class="filebtn secondary full-btn hidden" style="margin-top:10px;text-align:center" href="#">Download backup</a>
      </div>`;
    document.body.appendChild(dialog);

    document.getElementById('backupReadyCancel').addEventListener('click',()=>{
      cleanupPendingBackup();
      dialog.close();
    });

    document.getElementById('backupReadySave').addEventListener('click',savePendingBackup);

    document.getElementById('backupReadyFallback').addEventListener('click',()=>{
      const status=document.getElementById('backupReadyStatus');
      status.textContent='Download started. Check Files to confirm. Backup time stays unchanged.';
      status.classList.remove('hidden');
    });

    dialog.addEventListener('cancel',event=>{
      event.preventDefault();
      cleanupPendingBackup();
      dialog.close();
    });

    return dialog;
  }

  function setStatus(message,isError=false){
    const box=document.getElementById('backupReadyStatus');
    if(!box)return;
    box.textContent=message;
    box.classList.remove('hidden');
    box.style.borderColor=isError?'rgba(239,68,68,.55)':'';
  }

  function cleanupPendingBackup(){
    if(pendingBackup?.objectUrl){
      try{URL.revokeObjectURL(pendingBackup.objectUrl)}catch(_){ }
    }
    pendingBackup=null;
  }

  function withBackupMetadata(source,exportedAt,activityEntry){
    const snapshot=structuredClone(source);
    snapshot.backupMeta=snapshot.backupMeta||{};
    snapshot.backupMeta.lastExportAt=exportedAt;
    snapshot.backupMeta.lastExportVersion=typeof APP_VERSION==='string'?APP_VERSION:'1.0.1';
    snapshot.activity=Array.isArray(snapshot.activity)?snapshot.activity:[];
    snapshot.activity.unshift(structuredClone(activityEntry));
    snapshot.activity=snapshot.activity.slice(0,60);
    return snapshot;
  }

  async function buildEncryptedBackup(){
    if(!state)return null;

    const pass=prompt('New passphrase (required to restore)');
    if(!pass)return null;

    const exportedAt=nowISO();
    const activityEntry={id:uid(),at:exportedAt,action:'Backup exported',detail:'Manual backup created'};
    const snapshot=withBackupMetadata(state,exportedAt,activityEntry);

    const salt=crypto.getRandomValues(new Uint8Array(16));
    const iv=crypto.getRandomValues(new Uint8Array(12));
    const key=await deriveKey(pass,salt);
    const data=new TextEncoder().encode(JSON.stringify(snapshot));
    const ct=await crypto.subtle.encrypt({name:'AES-GCM',iv},key,data);

    const payload={
      format:'flowmap-encrypted-v1',
      app:'FlowMap',
      version:typeof APP_VERSION==='string'?APP_VERSION:'1.0.1',
      salt:safeB64(salt),
      iv:safeB64(iv),
      data:safeB64(ct)
    };

    const fileName=`FlowMap_Backup_${todayISO()}.bhub.json`;
    const file=new File([JSON.stringify(payload)],fileName,{type:'application/json'});
    const objectUrl=URL.createObjectURL(file);

    return {file,fileName,objectUrl,exportedAt,activityEntry};
  }

  async function recordSuccessfulExport(backup){
    if(!backup||!state)return;
    state.backupMeta=state.backupMeta||{};
    state.backupMeta.lastExportAt=backup.exportedAt;
    state.backupMeta.lastExportVersion=typeof APP_VERSION==='string'?APP_VERSION:'1.0.1';
    state.activity=Array.isArray(state.activity)?state.activity:[];
    if(!state.activity.some(x=>x?.id===backup.activityEntry.id)){
      state.activity.unshift(structuredClone(backup.activityEntry));
      state.activity=state.activity.slice(0,60);
    }
    await idbSet('state',state);
    renderAll();
    showToast('Backup exported',false);
  }

  async function savePendingBackup(){
    if(!pendingBackup)return;
    const saveBtn=document.getElementById('backupReadySave');
    const fallback=document.getElementById('backupReadyFallback');
    const dialog=document.getElementById('backupReadyDialog');

    saveBtn.disabled=true;
    const originalText=saveBtn.textContent;
    saveBtn.textContent='Opening…';

    try{
      const shareData={title:'FlowMap Backup',files:[pendingBackup.file]};
      const canFileShare=typeof navigator.share==='function' &&
        (typeof navigator.canShare!=='function' || navigator.canShare(shareData));

      if(!canFileShare){
        fallback.href=pendingBackup.objectUrl;
        fallback.download=pendingBackup.fileName;
        fallback.classList.remove('hidden');
        setStatus('Use Download backup on this device.',true);
        return;
      }

      await navigator.share(shareData);
      const completed=pendingBackup;
      await recordSuccessfulExport(completed);
      cleanupPendingBackup();
      dialog.close();
    }catch(err){
      if(err?.name==='AbortError'){
        setStatus('Save canceled. Try again.');
      }else{
        fallback.href=pendingBackup.objectUrl;
        fallback.download=pendingBackup.fileName;
        fallback.classList.remove('hidden');
        setStatus(`iOS could not open the native Save sheet (${err?.name||'Error'}: ${err?.message||'unknown error'}). Use Download backup below instead.`,true);
      }
    }finally{
      saveBtn.disabled=false;
      saveBtn.textContent=originalText;
    }
  }

  async function exportBackup(){
    try{
      cleanupPendingBackup();
      const dialog=ensureDialog();
      document.getElementById('backupReadyStatus').classList.add('hidden');
      document.getElementById('backupReadyFallback').classList.add('hidden');

      const saveBtn=document.getElementById('backupReadySave');
      saveBtn.disabled=true;
      saveBtn.textContent='Encrypting…';

      const built=await buildEncryptedBackup();
      if(!built){
        saveBtn.disabled=false;
        saveBtn.textContent='Save backup';
        return;
      }

      pendingBackup=built;
      const fallback=document.getElementById('backupReadyFallback');
      fallback.href=built.objectUrl;
      fallback.download=built.fileName;
      document.getElementById('backupReadyText').textContent=`${built.fileName}`;
      saveBtn.disabled=false;
      saveBtn.textContent='Save backup';
      dialog.showModal();
      document.getElementById('backupReadyTitle')?.focus();
    }catch(err){
      console.error('FlowMap backup hotfix failed',err);
      alert(`FlowMap could not prepare the encrypted backup (${err?.name||'Error'}: ${err?.message||'unknown error'}). Your financial data was not changed.`);
      cleanupPendingBackup();
    }
  }

  for(const id of ['backupBtn','exportBackupBtn','backupBeforeResetBtn']){
    onWrite(id,'click',exportBackup);
  }
})();

async function readEncryptedBackup(f){
 const payload=JSON.parse(await f.text());if(!['flowmap-encrypted-v1','billhub-encrypted-v1'].includes(payload.format))throw new Error('Unsupported backup');
 const pass=prompt('Backup passphrase');if(!pass)throw new Error('Canceled');
 const key=await deriveKey(pass,unb64(payload.salt));
 const pt=await crypto.subtle.decrypt({name:'AES-GCM',iv:unb64(payload.iv)},key,unb64(payload.data));
 const raw=JSON.parse(new TextDecoder().decode(pt));
 const sourceVersion=raw.backupMeta?.lastExportVersion||raw.version||'Unknown';
 const restored=normalizeStateInMemory(raw);
 restored.__restoreSourceVersion=sourceVersion;
 return restored;
}
function showRestorePreview(restored,fileName,fileModifiedAt=null){
 pendingRestore={state:restored,fileName};
 $('restorePreviewTitle').textContent=state?'Replace local data with backup?':'Restore backup?';
 const created=restored.backupMeta?.lastExportAt||(fileModifiedAt?new Date(fileModifiedAt).toISOString():null)||restored.createdAt||null;
 $('restorePreviewBody').innerHTML=`
   <div class="restore-label">File</div><div class="restore-value">${escapeHTML(fileName)}</div>
   <div class="restore-label">Created</div><div class="restore-value">${created?stamp(created):'Unknown'}</div>
   <div class="restore-label">Version</div><div class="restore-value">v${restored.__restoreSourceVersion||restored.version||'Unknown'}</div>
   <div class="restore-label">Balance</div><div class="restore-value">${money(restored.balance?.amount||0)}</div>
   <div class="restore-label">Recurring bills</div><div class="restore-value">${(restored.bills||[]).filter(x=>x.active!==false).length}</div>
   <div class="restore-label">Income sources</div><div class="restore-value">${(restored.incomeRules||[]).filter(x=>x.active!==false).length}</div>
   <div class="restore-label">Minimum balance</div><div class="restore-value">${money(restored.preferences?.minimumBalance??500)}</div>`;
 $('restorePreviewDialog').showModal();focusDialogTitle('restorePreviewTitle');
}
async function handleRestoreFile(f,input){
 if(!f)return;
 try{showRestorePreview(await readEncryptedBackup(f),f.name,f.lastModified)}
 catch(err){if(err.message!=='Canceled')alert('Restore failed. Check the file and passphrase.')}
 finally{if(input)input.value=''}
}
$('restoreBackupInput').addEventListener('change',e=>handleRestoreFile(e.target.files[0],e.target));
$('setupRestoreBackupInput').addEventListener('change',e=>handleRestoreFile(e.target.files[0],e.target));
$('cancelRestoreBtn').addEventListener('click',()=>{$('restorePreviewDialog').close();pendingRestore=null});
onWrite('confirmRestoreBtn','click',async()=>{
 if(!pendingRestore)return;
 const fileName=pendingRestore.fileName;
 if(state)prepareUndo('Restore backup',{preserveAudit:false});
 openMonths.clear();state=structuredClone(pendingRestore.state);
 delete state.__restoreSourceVersion;
 state.activity=state.activity||[];
 logActivity('Backup restored',fileName);
 await idbSet('state',state);
 pendingRestore=null;$('restorePreviewDialog').close();renderAll();showToast('Backup restored',!!currentUndo());
});

$('resetBtn').addEventListener('click',()=>{
 $('resetConfirmInput').value='';$('confirmResetBtn').disabled=true;$('resetDialog').showModal();focusDialogTitle('resetDialogTitle');
});
$('cancelResetBtn').addEventListener('click',()=>{$('resetDialog').close()});
$('resetConfirmInput').addEventListener('input',()=>{$('confirmResetBtn').disabled=$('resetConfirmInput').value.trim().toUpperCase()!=='DELETE'});
onWrite('confirmResetBtn','click',async()=>{
 if($('resetConfirmInput').value.trim().toUpperCase()!=='DELETE')return;
 await idbDel('state');
 try{await idbDel('snapshots')}catch(_){ }
 state=null;undoStack=[];$('resetDialog').close();renderAll();showToast('Local FlowMap data deleted',false);
});

onWrite('undoLastActionBtn','click',undoLastAction);
onWrite('toastUndoBtn','click',undoLastAction);

function parseVersion(v){return String(v||'0').split('.').map(x=>parseInt(x,10)||0)}
function compareVersions(a,b){
 const A=parseVersion(a),B=parseVersion(b),n=Math.max(A.length,B.length);
 for(let i=0;i<n;i++){if((A[i]||0)>(B[i]||0))return 1;if((A[i]||0)<(B[i]||0))return -1}
 return 0;
}
async function checkForUpdate(){
 updateInfo.status='checking';if(state)renderSettings();
 try{
   const r=await fetch(`./version.json?t=${Date.now()}`,{cache:'no-store'});if(!r.ok)throw new Error(`HTTP ${r.status}`);
   const j=await r.json();if(!j.version)throw new Error('Missing version');
   if(compareVersions(j.version,APP_VERSION)===0){
     if(j.engineVersion&&j.engineVersion!==REQUIRED_FINANCE_ENGINE_VERSION)throw new Error(`Server engine ${j.engineVersion} does not match app requirement ${REQUIRED_FINANCE_ENGINE_VERSION}`);
     if(j.engineFile&&j.engineFile!==FINANCE_ENGINE_FILE)throw new Error('Server engine file does not match this app build');
   }
   updateInfo={status:compareVersions(j.version,APP_VERSION)>0?'available':'ok',latest:j.version,checkedAt:nowISO(),error:null};
 }catch(err){updateInfo={status:'error',latest:null,checkedAt:nowISO(),error:err.message}}
 if(state)renderSettings();
}
async function forceRefreshApp(trigger=null){
 const btn=trigger?.currentTarget||$('forceRefreshBtn');
 const original=btn.textContent;
 btn.disabled=true;btn.textContent='Refreshing…';
 try{
   await armUpdateGuard(updateInfo.status==='available'?'app update':'force refresh');
   // Keep the offline copy until the replacement worker has installed.
   if('serviceWorker' in navigator){for(const r of await navigator.serviceWorker.getRegistrations())if(r.scope===new URL('./',location.href).href)try{await r.update()}catch(_){ }}
   window.location.reload();
 }catch(err){
   btn.disabled=false;btn.textContent=original;
   alert('Refresh stopped because FlowMap could not prepare the update safely. Your data was not changed.');
 }
}
$('checkUpdateBtn').addEventListener('click',checkForUpdate);
$('applyUpdateBtn').addEventListener('click',e=>forceRefreshApp(e));
$('forceRefreshBtn').addEventListener('click',e=>forceRefreshApp(e));
document.addEventListener('visibilitychange',()=>{
 if(document.visibilityState==='visible' && (!updateInfo.checkedAt||Date.now()-new Date(updateInfo.checkedAt).getTime()>15*60000))checkForUpdate();
});

function normalizeStateInMemory(s){
 if(!s)return s;
 // Additive runtime defaults only. Financial records are never rewritten on app load.
 if(!Array.isArray(s.categories))s.categories=blankState().categories;
 if(!s.balance)s.balance={amount:0,updatedAt:null};
 if(!Array.isArray(s.balanceHistory))s.balanceHistory=[];
 if(!Array.isArray(s.bills))s.bills=[];
 if(!Array.isArray(s.incomeRules))s.incomeRules=[];
 if(!Array.isArray(s.manualItems))s.manualItems=[];
 if(!Array.isArray(s.reconciledEventIds))s.reconciledEventIds=[];
 if(!Array.isArray(s.goals))s.goals=[];
 if(!s.preferences)s.preferences={};
 if(!Array.isArray(s.activity))s.activity=[];
 if(!s.backupMeta)s.backupMeta={lastExportAt:null,lastExportVersion:null};
 if(!s.schemaVersion)s.schemaVersion=DATA_SCHEMA_VERSION;
 return s;
}

$('startupRepairBtn')?.addEventListener('click',repairAppFiles);

if('serviceWorker' in navigator)navigator.serviceWorker.register('./sw.js').catch(()=>{});
(async()=>{
 const engineCheck=runFinanceEngineContractTests();
 financeRuntimeStatus=engineCheck;
 if(!engineCheck.ok){
   startupFailure('FlowMap stopped safely',`Finance engine verification failed: ${engineCheck.detail}. No financial data was changed.`);
   return;
 }
 await openDB();
 state=await idbGet('state')||null;
 if(state){
   state=await verifyUpdateGuard(state);
   state=normalizeStateInMemory(state);
   const stateCheck=runReadOnlyStateChecks(state);
   if(!stateCheck.ok){
     startupFailure('FlowMap stopped safely',`Read-only financial consistency checks failed: ${stateCheck.detail}. FlowMap has not changed your financial records.`);
     return;
   }
   financeRuntimeStatus={...engineCheck,stateChecks:stateCheck.checks,detail:`${engineCheck.testsPassed} engine contracts and ${stateCheck.checks} current-state checks passed`};
 }
 renderAll();
 checkForUpdate();
 if(updateGuardNotice)setTimeout(()=>showToast(updateGuardNotice,false),250);
})();
