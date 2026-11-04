/* FlowMap v0.8.0 emergency backup-export hotfix v2.
   2026-11-04
   This file does not alter forecasting, recurring logic, balances, pools,
   the finance engine, database schema, or stored financial records.
   It only replaces encrypted-backup preparation/delivery.

   v2 fixes large iOS backups by converting encrypted bytes to Base64 in
   bounded chunks instead of spreading the entire byte array into one call. */
(()=>{
  'use strict';

  const HOTFIX_ID='flowmap-backup-hotfix-2026-11-04-v2';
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
    let dialog=document.getElementById('backupReadyHotfixDialog');
    if(dialog)return dialog;

    dialog=document.createElement('dialog');
    dialog.id='backupReadyHotfixDialog';
    dialog.innerHTML=`
      <div class="dialog-shell">
        <h3 id="backupReadyHotfixTitle" tabindex="-1">Backup ready</h3>
        <p id="backupReadyHotfixText" class="muted">Your encrypted FlowMap backup is ready. Tap Save Backup, then choose Save to Files.</p>
        <div id="backupReadyHotfixStatus" class="notice hidden"></div>
        <div class="dialog-actions">
          <button id="backupReadyHotfixCancel" type="button" class="secondary">Cancel</button>
          <button id="backupReadyHotfixSave" type="button">Save Backup</button>
        </div>
        <a id="backupReadyHotfixFallback" class="filebtn secondary full-btn hidden" style="margin-top:10px;text-align:center" href="#">Download backup file</a>
        <p class="muted small" style="margin-top:10px">This only exports a copy of your local FlowMap data. It does not change balances, bills, income, pools, or forecast logic.</p>
      </div>`;
    document.body.appendChild(dialog);

    document.getElementById('backupReadyHotfixCancel').addEventListener('click',()=>{
      cleanupPendingBackup();
      dialog.close();
    });

    document.getElementById('backupReadyHotfixSave').addEventListener('click',savePendingBackup);

    document.getElementById('backupReadyHotfixFallback').addEventListener('click',()=>{
      const status=document.getElementById('backupReadyHotfixStatus');
      status.textContent='Download started. If iOS opens the file, use Share → Save to Files. FlowMap will not mark it exported because the browser cannot confirm that fallback downloads completed.';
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
    const box=document.getElementById('backupReadyHotfixStatus');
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
    snapshot.backupMeta.lastExportVersion=typeof APP_VERSION==='string'?APP_VERSION:'0.8.0';
    snapshot.activity=Array.isArray(snapshot.activity)?snapshot.activity:[];
    snapshot.activity.unshift(structuredClone(activityEntry));
    snapshot.activity=snapshot.activity.slice(0,60);
    return snapshot;
  }

  async function buildEncryptedBackup(){
    if(!state)return null;

    const pass=prompt('Create a backup passphrase. You will need it to restore this backup.');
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
      version:typeof APP_VERSION==='string'?APP_VERSION:'0.8.0',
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
    state.backupMeta.lastExportVersion=typeof APP_VERSION==='string'?APP_VERSION:'0.8.0';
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
    const saveBtn=document.getElementById('backupReadyHotfixSave');
    const fallback=document.getElementById('backupReadyHotfixFallback');
    const dialog=document.getElementById('backupReadyHotfixDialog');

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
        setStatus('The native Save sheet is unavailable here. Tap Download backup file below, then save it in Files.',true);
        return;
      }

      await navigator.share(shareData);
      const completed=pendingBackup;
      await recordSuccessfulExport(completed);
      cleanupPendingBackup();
      dialog.close();
    }catch(err){
      if(err?.name==='AbortError'){
        setStatus('Save was canceled. Your encrypted backup is still ready; tap Save Backup again when you are ready.');
      }else{
        fallback.href=pendingBackup.objectUrl;
        fallback.download=pendingBackup.fileName;
        fallback.classList.remove('hidden');
        setStatus(`iOS could not open the native Save sheet (${err?.name||'Error'}: ${err?.message||'unknown error'}). Use Download backup file below instead.`,true);
      }
    }finally{
      saveBtn.disabled=false;
      saveBtn.textContent=originalText;
    }
  }

  async function hotfixExport(){
    try{
      cleanupPendingBackup();
      const dialog=ensureDialog();
      document.getElementById('backupReadyHotfixStatus').classList.add('hidden');
      document.getElementById('backupReadyHotfixFallback').classList.add('hidden');

      const saveBtn=document.getElementById('backupReadyHotfixSave');
      saveBtn.disabled=true;
      saveBtn.textContent='Encrypting…';

      const built=await buildEncryptedBackup();
      if(!built){
        saveBtn.disabled=false;
        saveBtn.textContent='Save Backup';
        return;
      }

      pendingBackup=built;
      const fallback=document.getElementById('backupReadyHotfixFallback');
      fallback.href=built.objectUrl;
      fallback.download=built.fileName;
      document.getElementById('backupReadyHotfixText').textContent=`${built.fileName} is encrypted and ready. Tap Save Backup, then choose Save to Files.`;
      saveBtn.disabled=false;
      saveBtn.textContent='Save Backup';
      dialog.showModal();
      document.getElementById('backupReadyHotfixTitle')?.focus();
    }catch(err){
      console.error('FlowMap backup hotfix failed',err);
      alert(`FlowMap could not prepare the encrypted backup (${err?.name||'Error'}: ${err?.message||'unknown error'}). Your financial data was not changed.`);
      cleanupPendingBackup();
    }
  }

  document.addEventListener('click',event=>{
    const trigger=event.target?.closest?.('#backupBtn,#exportBackupBtn,#backupBeforeResetBtn');
    if(!trigger)return;
    event.preventDefault();
    event.stopImmediatePropagation();
    hotfixExport();
  },true);

  window.FlowMapBackupHotfix={
    id:HOTFIX_ID,
    active:true,
    largeBackupEncoding:'chunked'
  };
})();
