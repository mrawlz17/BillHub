(function(root,factory){
  const api=factory();
  if(typeof module==='object'&&module.exports)module.exports=api;
  if(root)root.FlowMapFinance=api;
})(typeof globalThis!=='undefined'?globalThis:this,function(){
  'use strict';

  const RESOLVED_OUTFLOW=new Set(['cleared','skipped']);
  const RESOLVED_INCOME=new Set(['received','skipped']);

  function localDate(d){
    if(d instanceof Date)return new Date(d.getTime());
    if(typeof d==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(d))return new Date(d+'T12:00:00');
    return new Date(d);
  }
  function isoDate(d){
    const x=localDate(d);x.setHours(12,0,0,0);return x.toISOString().slice(0,10);
  }
  function addMonths(date,n){const d=localDate(date);d.setMonth(d.getMonth()+n);return d}
  function safeDay(year,month,day){const last=new Date(year,month+1,0).getDate();return new Date(year,month,Math.min(day,last),12)}
  function secondMonday(year,month){const d=new Date(year,month,1,12),dow=d.getDay(),firstMonday=1+((1-dow+7)%7);return new Date(year,month,firstMonday+7,12)}
  function biweeklyDates(anchor,start,end){
    let a=localDate(anchor);a.setHours(12,0,0,0);
    const s=localDate(start),e=localDate(end);s.setHours(12,0,0,0);e.setHours(12,0,0,0);
    // Calendar-day arithmetic is deliberate. Millisecond increments drift by one
    // hour across daylight-saving transitions and can drop a boundary payday.
    while(a>s){a=new Date(a);a.setDate(a.getDate()-14);a.setHours(12,0,0,0)}
    while(a<s){a=new Date(a);a.setDate(a.getDate()+14);a.setHours(12,0,0,0)}
    const arr=[];
    for(let d=new Date(a);d<=e;){
      arr.push(new Date(d));
      d=new Date(d);d.setDate(d.getDate()+14);d.setHours(12,0,0,0);
    }
    return arr;
  }
  function checkpointDate(state){
    const d=state?.balance?.updatedAt?new Date(state.balance.updatedAt):new Date();
    d.setHours(0,0,0,0);return d;
  }
  function forecastEnd(start,months){return new Date(start.getFullYear(),start.getMonth()+months,0,23,59,59,999)}
  function monthKey(date){const d=localDate(date);return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}`}
  function cents(n){return Math.round((Number(n)||0)*100)}
  function fromCents(n){return n/100}
  function num(n){const x=Number(n);return Number.isFinite(x)?x:0}
  function clone(x){return JSON.parse(JSON.stringify(x))}
  function stableStringify(value){
    if(value===null||typeof value!=='object')return JSON.stringify(value);
    if(Array.isArray(value))return '['+value.map(stableStringify).join(',')+']';
    return '{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+stableStringify(value[k])).join(',')+'}';
  }

  function isIncome(x){return x?.type==='income'}
  function isResolved(x){return isIncome(x)?RESOLVED_INCOME.has(x?.status):RESOLVED_OUTFLOW.has(x?.status)}
  function isUnresolvedOutflow(x){return !!x&&!isIncome(x)&&!RESOLVED_OUTFLOW.has(x.status)}
  function isUnresolvedIncome(x){return !!x&&isIncome(x)&&!RESOLVED_INCOME.has(x.status)}
  function cashDeltaCents(x){if(isResolved(x))return 0;return isIncome(x)?Math.abs(cents(x.amount)):-Math.abs(cents(x.amount))}

  function genBillOccurrences(state,start,end){
    const out=[];
    for(const b of (state?.bills||[]).filter(x=>x.active!==false)){
      if(b.schedule==='monthly_day'){
        let cur=new Date(start.getFullYear(),start.getMonth(),1,12),stop=new Date(end.getFullYear(),end.getMonth(),1,12);
        while(cur<=stop){
          const dt=safeDay(cur.getFullYear(),cur.getMonth(),b.day||1);
          if(dt>=start&&dt<=end)out.push({id:`rule:${b.id}:${isoDate(dt)}`,ruleId:b.id,type:'expense',kind:b.kind||'bill',name:b.name,category:b.category,amount:num(b.amount),date:isoDate(dt),status:'upcoming',generated:true});
          cur=addMonths(cur,1);
        }
      }else if(b.schedule==='biweekly'&&b.anchor){
        for(const dt of biweeklyDates(b.anchor,start,end))out.push({id:`rule:${b.id}:${isoDate(dt)}`,ruleId:b.id,type:'expense',kind:b.kind||'pool',name:b.name,category:b.category,amount:num(b.amount),date:isoDate(dt),status:'upcoming',generated:true});
      }else if(b.schedule==='second_monday'){
        let cur=new Date(start.getFullYear(),start.getMonth(),1,12),stop=new Date(end.getFullYear(),end.getMonth(),1,12);
        while(cur<=stop){
          const dt=secondMonday(cur.getFullYear(),cur.getMonth());
          if(dt>=start&&dt<=end)out.push({id:`rule:${b.id}:${isoDate(dt)}`,ruleId:b.id,type:'expense',kind:b.kind||'bill',name:b.name,category:b.category,amount:num(b.amount),date:isoDate(dt),status:'upcoming',generated:true});
          cur=addMonths(cur,1);
        }
      }
    }
    return out;
  }

  function payDays(rule,month){
    const days=month && rule.payDaysFrom && month<rule.payDaysFrom
      ? rule.previousPayDays : rule.payDays;
    if(days==null)return [10,25];
    if(!Array.isArray(days)||days.length!==2||!days.every(Number.isInteger)||
       days[0]<1||days[0]>27||days[1]<=days[0]||days[1]>31)
      throw new Error('Invalid twice-monthly pay dates');
    return days;
  }
  function genIncomeOccurrences(state,start,end){
    const out=[];
    for(const r of (state?.incomeRules||[]).filter(x=>x.active!==false)){
      if(r.schedule==='twice_monthly'){
        let cur=new Date(start.getFullYear(),start.getMonth(),1,12),stop=new Date(end.getFullYear(),end.getMonth(),1,12);
        while(cur<=stop){
          for(const day of payDays(r,monthKey(cur))){
            const dt=safeDay(cur.getFullYear(),cur.getMonth(),day);
            if(dt>=start&&dt<=end)out.push({id:`income:${r.id}:${isoDate(dt)}`,ruleId:r.id,type:'income',kind:'paycheck',name:r.name,category:'Income',amount:num(r.amount),date:isoDate(dt),status:'upcoming',generated:true});
          }
          cur=addMonths(cur,1);
        }
      }else if(r.schedule==='biweekly'&&r.anchor){
        for(const dt of biweeklyDates(r.anchor,start,end))out.push({id:`income:${r.id}:${isoDate(dt)}`,ruleId:r.id,type:'income',kind:'paycheck',name:r.name,category:'Income',amount:num(r.amount),date:isoDate(dt),status:'upcoming',generated:true});
      }else if(r.schedule==='second_monday'){
        let cur=new Date(start.getFullYear(),start.getMonth(),1,12),stop=new Date(end.getFullYear(),end.getMonth(),1,12);
        while(cur<=stop){
          const dt=secondMonday(cur.getFullYear(),cur.getMonth());
          if(dt>=start&&dt<=end)out.push({id:`income:${r.id}:${isoDate(dt)}`,ruleId:r.id,type:'income',kind:'paycheck',name:r.name,category:'Income',amount:num(r.amount),date:isoDate(dt),status:'upcoming',generated:true});
          cur=addMonths(cur,1);
        }
      }
    }
    return out;
  }

  function recurringRuleById(state,id){
    if(!id)return null;
    return (state?.bills||[]).find(x=>x.id===id)||(state?.incomeRules||[]).find(x=>x.id===id)||null;
  }
  function hasMultipleOccurrencesPerMonth(rule){
    return !!rule&&['biweekly','twice_monthly'].includes(rule.schedule);
  }
  function suppressionSets(state,manuals){
    const exact=new Set(),month=new Set(),nameMonth=new Set();
    for(const x of manuals.filter(x=>x.overrideRuleId)){
      const rule=recurringRuleById(state,x.overrideRuleId);
      const sourceDate=x.overrideOccurrenceDate||x.originalOccurrenceDate||x.date;
      if(sourceDate)exact.add(`${x.overrideRuleId}|${sourceDate}`);
      // Legacy month-level overrides are safe only for schedules that generate at
      // most one occurrence per month. Using a month key for biweekly or
      // twice-monthly rules can accidentally suppress later paychecks/payments.
      if(!hasMultipleOccurrencesPerMonth(rule)){
        const mk=x.overrideMonth||String(x.date||'').slice(0,7);
        if(mk)month.add(`${x.overrideRuleId}|${mk}`);
        if(x.overrideRuleName&&mk)nameMonth.add(`${x.overrideRuleName}|${mk}`);
      }
    }
    return {exact,month,nameMonth};
  }
  function suppressesGenerated(x,s){
    const mk=String(x.date||'').slice(0,7);
    return s.exact.has(`${x.ruleId}|${x.date}`)||s.month.has(`${x.ruleId}|${mk}`)||s.nameMonth.has(`${x.name}|${mk}`);
  }

  function projectedItems(state,months=6,additionalItems=[]){
    const start=checkpointDate(state),end=forecastEnd(start,months);
    let generated=[...genBillOccurrences(state,start,end),...genIncomeOccurrences(state,start,end)];
    const allManuals=state?.manualItems||[];
    const manuals=allManuals.flatMap(x=>{
      if(!x?.date)return [];
      const dt=localDate(x.date);
      const carry=(isUnresolvedOutflow(x)||isUnresolvedIncome(x))&&dt<start;
      if(dt>end||(!carry&&dt<start))return [];
      return [{...x,...(carry?{forecastDate:isoDate(start),carriedOverdue:true}:{})}];
    });
    const extras=(additionalItems||[]).filter(x=>{
      if(!x?.date)return false;const dt=localDate(x.date);return dt>=start&&dt<=end;
    });
    // Suppression is semantic, not display-scoped. A resolved skip/override must
    // continue suppressing its generated occurrence even after its own date is
    // behind the current balance checkpoint.
    const suppress=suppressionSets(state,allManuals);
    generated=generated.filter(x=>!suppressesGenerated(x,suppress));
    return [...generated,...manuals,...extras].sort((a,b)=>{
      const ad=a.forecastDate||a.date,bd=b.forecastDate||b.date;
      if(ad!==bd)return ad.localeCompare(bd);
      if(a.type!==b.type)return a.type==='income'?-1:1;
      return String(a.id).localeCompare(String(b.id));
    });
  }

  function projection(state,months=6,additionalItems=[]){
    const items=projectedItems(state,months,additionalItems);
    let bal=cents(state?.balance?.amount),low=bal,lowDate=state?.balance?.updatedAt||new Date().toISOString();
    const rows=[];
    for(const x of items){
      const delta=cashDeltaCents(x);if(delta===0)continue;
      bal+=delta;
      rows.push({...x,projectedBalance:fromCents(bal)});
      if(bal<low){low=bal;lowDate=x.forecastDate||x.date}
    }
    return {items,rows,ending:fromCents(bal),low:fromCents(low),lowDate};
  }

  function monthBuckets(state,months=6,additionalItems=[]){
    const items=projectedItems(state,months,additionalItems);
    const startDate=checkpointDate(state);
    let working=cents(state?.balance?.amount);
    const result=[];
    for(let i=0;i<months;i++){
      const mStart=new Date(startDate.getFullYear(),startDate.getMonth()+i,1,0,0,0,0);
      const mEnd=new Date(startDate.getFullYear(),startDate.getMonth()+i+1,0,23,59,59,999);
      const opening=working;let income=0,expenses=0;const monthItems=[];
      for(const x of items){
        const dt=localDate(x.forecastDate||x.date);
        if(dt<mStart||dt>mEnd)continue;
        const delta=cashDeltaCents(x);if(delta===0)continue;
        working+=delta;
        if(delta>0)income+=delta;else expenses+=-delta;
        monthItems.push({...x,projectedAfter:fromCents(working)});
      }
      const key=`${mStart.getFullYear()}-${String(mStart.getMonth()+1).padStart(2,'0')}`;
      const incomeCounts={};
      for(const x of monthItems.filter(isIncome))incomeCounts[x.name]=(incomeCounts[x.name]||0)+1;
      const threePaySources=(state?.incomeRules||[]).filter(r=>r.schedule==='biweekly'&&(incomeCounts[r.name]||0)>=3).map(r=>r.name);
      result.push({
        key,
        label:mStart.toLocaleDateString('en-US',{month:'short',year:'numeric'}),
        longLabel:mStart.toLocaleDateString('en-US',{month:'long',year:'numeric'}),
        opening:fromCents(opening),income:fromCents(income),expenses:fromCents(expenses),
        net:fromCents(income-expenses),ending:fromCents(working),items:monthItems,incomeCounts,threePaySources
      });
    }
    return result;
  }

  function dueRecurringOccurrences(state,cutoffISO,{includeIncome=true}={}){
    const start=checkpointDate(state),cutoff=localDate(cutoffISO);cutoff.setHours(0,0,0,0);
    if(!(cutoff>start))return [];
    const end=new Date(cutoff);end.setHours(23,59,59,999);
    let generated=[...genBillOccurrences(state,start,end),...(includeIncome?genIncomeOccurrences(state,start,end):[])].filter(x=>x.date<cutoffISO);
    const manuals=state?.manualItems||[],s=suppressionSets(state,manuals);
    return generated.filter(x=>!suppressesGenerated(x,s));
  }

  function reconciliationCandidates(state,diff,cutoffISO,maxItems=3){
    const target=Math.abs(cents(diff));if(!target)return [];
    const cutoff=localDate(cutoffISO||isoDate(new Date()));cutoff.setHours(23,59,59,999);
    const wantIncome=diff>0;
    const pool=projectedItems(state,6).filter(x=>{
      if(isResolved(x))return false;
      if(wantIncome!==isIncome(x))return false;
      const due=localDate(x.date);
      // Pending outflows can clear before their nominal date. Other unresolved
      // items become candidates once their expected/due date is reached.
      return (!wantIncome&&x.status==='pending')||due<=cutoff;
    }).map(x=>({...x,_cents:Math.abs(cents(x.amount))})).filter(x=>x._cents>0&&x._cents<=target);
    const results=[];const limit=Math.max(1,Math.min(3,maxItems||3));
    function walk(start,left,chosen){
      if(results.length>=5)return;
      if(left===0){results.push(chosen.slice());return}
      if(chosen.length>=limit)return;
      for(let i=start;i<pool.length;i++){
        const v=pool[i]._cents;if(v>left)continue;
        chosen.push(pool[i]);walk(i+1,left-v,chosen);chosen.pop();
        if(results.length>=5)return;
      }
    }
    walk(0,target,[]);
    return results.map(group=>group.map(({_cents,...x})=>x));
  }

  function pendingTotal(state){
    return fromCents((state?.manualItems||[]).filter(x=>!isIncome(x)&&x.status==='pending').reduce((sum,x)=>sum+Math.abs(cents(x.amount)),0));
  }
  function availableSpendingPools(state){
    const firstMonth=monthKey(checkpointDate(state));
    const seen=new Set();
    return projectedItems(state,1).flatMap(x=>{
      // The recurring rule is authoritative for whether an occurrence is a
      // spending pool. Older/current-month overrides may still carry a legacy
      // kind such as "bill" even after the recurring rule was changed to a
      // pool. Those occurrences must remain available in balance allocation.
      const ruleId=x.ruleId||x.overrideRuleId||x.relatedRuleId;
      const rule=recurringRuleById(state,ruleId);
      const poolKind=x.kind==='pool'||rule?.kind==='pool';
      if(!poolKind||!isUnresolvedOutflow(x)||cents(x.amount)<=0)return [];
      const forecastMonth=monthKey(x.forecastDate||x.date);
      if(forecastMonth!==firstMonth||seen.has(x.id))return [];
      seen.add(x.id);
      return [{...x,kind:'pool',poolRuleId:rule?.id||ruleId||null}];
    });
  }
  function clearedSpendingByCategory(state){
    const sums={};
    for(const x of state?.manualItems||[]){
      if(x.type!=='expense'||x.status!=='cleared'||x.kind==='savings_transfer')continue;
      const c=x.category||'Other';sums[c]=(sums[c]||0)+Math.abs(cents(x.amount));
    }
    return Object.fromEntries(Object.entries(sums).map(([k,v])=>[k,fromCents(v)]));
  }

  function protectedCore(state){
    return {
      categories:state?.categories||[],balance:state?.balance||null,balanceHistory:state?.balanceHistory||[],
      bills:state?.bills||[],incomeRules:state?.incomeRules||[],manualItems:state?.manualItems||[],
      reconciledEventIds:state?.reconciledEventIds||[],goals:state?.goals||[],preferences:state?.preferences||{}
    };
  }
  function protectedFingerprint(state){return stableStringify(protectedCore(state))}


  return {
    VERSION:'1.0.5',
    localDate,isoDate,addMonths,safeDay,secondMonday,biweeklyDates,monthKey,cents,fromCents,
    isIncome,isResolved,isUnresolvedOutflow,isUnresolvedIncome,cashDeltaCents,
    payDays,genBillOccurrences,genIncomeOccurrences,projectedItems,projection,monthBuckets,dueRecurringOccurrences,
    pendingTotal,availableSpendingPools,reconciliationCandidates,clearedSpendingByCategory,protectedCore,protectedFingerprint,stableStringify,clone
  };
});
