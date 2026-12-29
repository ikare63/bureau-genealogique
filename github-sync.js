/* Bureau généalogique — synchronisation commune v1
   Pas de données ou de jeton dans le code. Six clients, un fichier par client. */
(function(root){
'use strict';
const TOKEN_KEYS=['bureau-genealogique-github-token-v1','ecosystem-github-token-v1','scriptoria-github-token-v2'];
const now=()=>new Date().toISOString();
const encode=s=>encodeURIComponent(s);
function token(){for(const k of TOKEN_KEYS){const v=sessionStorage.getItem(k);if(v)return v}return ''}
function setToken(v){for(const k of TOKEN_KEYS)v?sessionStorage.setItem(k,v):sessionStorage.removeItem(k)}
function parse(s){try{return JSON.parse(s||'null')}catch{return null}}
function canonical(v){
 if(Array.isArray(v))return '['+v.map(canonical).join(',')+']';
 if(v&&typeof v==='object')return '{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonical(v[k])).join(',')+'}';
 return JSON.stringify(v);
}
async function digest(text){
 const bytes=new TextEncoder().encode(canonical(JSON.parse(text)));
 return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),b=>b.toString(16).padStart(2,'0')).join('');
}
function b64(text){const bytes=new TextEncoder().encode(text);let s='';for(let i=0;i<bytes.length;i+=32768)s+=String.fromCharCode(...bytes.subarray(i,i+32768));return btoa(s)}
function from64(s){return new TextDecoder('utf-8',{fatal:true}).decode(Uint8Array.from(atob(s.replace(/\s/g,'')),c=>c.charCodeAt(0)))}
function target(c){return [c.owner.toLowerCase(),c.repo.toLowerCase(),c.branch,c.path].join('\n')}
function configValid(c){return /^[a-z0-9][a-z0-9-]*$/i.test(c.owner)&&/^[a-z0-9_.-]+$/i.test(c.repo)&&!!c.branch&&!!c.path&&c.path.split('/').every(p=>p&&p!=='.'&&p!=='..')}
function repoURL(c){return 'https://api.github.com/repos/'+encode(c.owner)+'/'+encode(c.repo)}
function contentURL(c){return repoURL(c)+'/contents/'+c.path.split('/').map(encode).join('/')}
function failure(message,code){const e=new Error(message);e.code=code;return e}
async function api(url,options={}){
 const t=token();if(!t)throw failure('Saisir le jeton du dépôt privé sur cet appareil.','auth');
 const ctrl=new AbortController(),timeout=setTimeout(()=>ctrl.abort(),45000);
 try{
  const res=await fetch(url,{...options,cache:'no-store',redirect:'error',signal:ctrl.signal,headers:{'Accept':'application/vnd.github+json','Authorization':'Bearer '+t,'X-GitHub-Api-Version':'2022-11-28',...options.headers}});
  if(res.status===401||res.status===403)throw failure('Accès GitHub refusé, jeton expiré ou limite API atteinte. Vérifier Contents : lecture/écriture.','auth');
  return res;
 }finally{clearTimeout(timeout)}
}
async function lookup(c){
 if(!configValid(c))throw failure('Configuration GitHub invalide.','config');
 const r=await api(contentURL(c)+'?ref='+encode(c.branch),{headers:{Accept:'application/vnd.github.object+json'}});
 if(r.status===404){
  // GitHub masque aussi les dépôts privés non autorisés avec 404.
  const branch=await api(repoURL(c)+'/branches/'+encode(c.branch));
  if(!branch.ok)throw failure('Dépôt privé ou branche inaccessible. Vérifier le jeton et le nom du dépôt.','auth');
  const repo=await api(repoURL(c));
  if(!repo.ok)throw failure('Dépôt inaccessible.','auth');
  const info=await repo.json();if(!info.private)throw failure('Le dépôt de sauvegarde doit être privé.','config');
  return null;
 }
 if(!r.ok)throw failure('Lecture GitHub impossible ('+r.status+').','network');
 const j=await r.json();if(j.type!=='file'||!/^[a-f0-9]{40,64}$/i.test(j.sha||''))throw failure('Le chemin ne désigne pas un fichier JSON.','config');
 return j.sha;
}
async function verifyPrivate(c){
 const r=await api(repoURL(c));
 if(!r.ok)throw failure('Dépôt privé non accessible.','auth');
 if(!(await r.json()).private)throw failure('Le dépôt de sauvegarde doit être privé.','config');
}
async function readBlob(c,sha){
 if(!sha)return null;
 const r=await api(repoURL(c)+'/git/blobs/'+encode(sha));
 if(!r.ok)throw failure('Lecture du contenu distant impossible ('+r.status+').','network');
 const j=await r.json();
 if(j.encoding!=='base64'||j.sha!==sha||typeof j.content!=='string')throw failure('Réponse distante incohérente.','invalid');
 const text=from64(j.content);JSON.parse(text);return text;
}
async function upload(c,sha,text,app){
 // Vérification de la confidentialité à chaque écriture, même si le dépôt a changé depuis la dernière connexion.
 await verifyPrivate(c);
 const body={message:app+' — synchronisation '+now(),content:b64(text),branch:c.branch};
 if(sha)body.sha=sha;
 const r=await api(contentURL(c),{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
 if(r.status===409||r.status===422)throw failure('GitHub a changé entre la lecture et l’écriture. Réessayer après vérification.','conflict');
 if(!r.ok)throw failure('Écriture GitHub impossible ('+r.status+').','network');
 const result=await r.json();
 if(!result.content?.sha)throw failure('Écriture non confirmée. Vérifier la copie distante avant de réessayer.','network');
 return {sha:result.content.sha,commit:result.commit?.sha||''};
}
// Sauvegarde de sécurité indépendante des bases des applications. Une copie locale précédente par application.
function backupDB(){
 return new Promise((resolve,reject)=>{
  const req=indexedDB.open('bg-sync-safety-v1',1);
  req.onupgradeneeded=()=>req.result.createObjectStore('snapshots');
  req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);req.onblocked=()=>reject(Error('Stockage de sécurité bloqué.'));
 });
}
async function protect(key,text){
 const db=await backupDB();
 try{await new Promise((resolve,reject)=>{const tx=db.transaction('snapshots','readwrite');tx.objectStore('snapshots').put({text,at:now()},key);tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error||Error('Sauvegarde de sécurité annulée.'))})}finally{db.close()}
}
async function previous(key){
 const db=await backupDB();try{return await new Promise((resolve,reject)=>{const q=db.transaction('snapshots').objectStore('snapshots').get(key);q.onsuccess=()=>resolve(q.result||null);q.onerror=()=>reject(q.error)})}finally{db.close()}
}
function download(name,text){const u=URL.createObjectURL(new Blob([text],{type:'application/json'})),a=document.createElement('a');a.href=u;a.download=name;document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(u),5000)}
// Fonction pure : jamais de comparaison par date de modification entre appareils.
function decide(base,localHash,remoteSha,remoteHash){
 if(remoteSha&&remoteHash&&localHash===remoteHash)return 'equal';
 if(!base)return remoteSha?'setup':'missing';
 if(!remoteSha)return 'deleted';
 if(remoteSha===base.remoteSha)return localHash===base.localHash?'equal':'push';
 return localHash===base.localHash?'pull':'conflict';
}
function create(o){
 const key='bg-sync-v1:'+o.id, signalKey=key+':local-change', get=()=>parse(localStorage.getItem(key))||{};
 let saved=get(), config={...o.config(),...(saved.config||{}),path:o.id+'.json'}, initial=false, ready=false,busy=false,foreign=false,timer=null,poll=null,dialog=null,statusText='Initialisation…',statusCode='dirty',lastRemote=null,dirtySignal=false,interacted=false;
 function show(code,msg){
  statusCode=code;statusText=msg;
  const b=document.querySelector(o.button);if(b){b.dataset.syncState=code;b.title='GitHub — '+msg;b.setAttribute('aria-label','GitHub — '+msg)}
  const s=dialog?.querySelector('[data-bg-status]');if(s)s.textContent=msg;
 }
 function saveMeta(patch){
  const next={...saved,...patch,config:{...config},revision:crypto.randomUUID?.()||String(Math.random()),updatedAt:now()};
  localStorage.setItem(key,JSON.stringify(next));saved=next;return next;
 }
 function assertScope(){
  if(foreign||get().revision!==saved.revision)throw failure('Une autre fenêtre a modifié cette application. Fermer celle-ci et rouvrir la version la plus récente.','conflict');
 }
 function base(){return saved.base?.target===target(config)?saved.base:null}
 function local(){let text=o.snapshot();JSON.parse(text);return text}
 function mark(){
  if(!ready)return;
  dirtySignal=true;
  try{localStorage.setItem(signalKey,now()+Math.random())}catch{}
  if(!busy)show('dirty','Modifications locales à synchroniser');
  schedule(6000);
 }
 function refresh(){if(!navigator.onLine)show('offline','Hors connexion — données locales conservées');else if(!token())show('dirty','Jeton requis sur cet appareil');else show(statusCode,statusText)}
 function schedule(ms){clearTimeout(timer);if(ready&&saved.auto)timer=setTimeout(()=>run('auto'),ms)}
 async function checkUnchanged(hash){
  assertScope();if(await digest(local())!==hash)throw failure('Les données ont changé pendant la synchronisation ; aucun remplacement.','dirty');
 }
 function safeAutoPull(){return initial&&!interacted&&!o.hasEditor?.()&&!dirtySignal&&!document.hidden}
 async function markSuccess(remoteSha,localHash,commit='',editAt=localStorage.getItem(signalKey)){
  assertScope();
  dirtySignal=await digest(local())!==localHash;
  assertScope();
  saveMeta({base:{target:target(config),remoteSha,localHash,editSignal:editAt},lastSyncAt:now(),lastCommitSha:commit});
  try{o.onSync?.({config,sha:remoteSha,commit,at:saved.lastSyncAt,dirty:dirtySignal})}catch{}
  show(dirtySignal?'dirty':'ok',dirtySignal?'Des modifications restent à envoyer':'À jour · '+new Date(saved.lastSyncAt).toLocaleTimeString('fr-FR',{hour:'2-digit',minute:'2-digit'}));
  if(dirtySignal)schedule(6000);
 }
 async function core(mode){
  assertScope();
  if(!navigator.onLine)throw failure('Hors connexion — les données locales restent disponibles.','offline');
  if(!token())throw failure('Saisir le jeton GitHub sur cet appareil.','auth');
  if(mode==='auto'&&!saved.auto)return;
  if(mode==='auto'&&dialog?.open)return;
  const before=local(),editAt=localStorage.getItem(signalKey),localHash=await digest(before);
  const remoteSha=await lookup(config),b=base();
  let remoteText=null,remoteHash=null,remoteDoc=null;
  // Récupération par SHA immuable : le JSON ne peut pas provenir d'une version différente.
  if(remoteSha&&(!b||remoteSha!==b.remoteSha||mode==='pull'||mode==='remote'||mode==='push')){
   remoteText=await readBlob(config,remoteSha);remoteDoc=o.validate(JSON.parse(remoteText));
   if(!remoteDoc)throw failure('Le JSON distant n’est pas reconnu par '+o.name+'. Aucun écrasement.','invalid');
   remoteHash=await digest(remoteText);lastRemote={sha:remoteSha,text:remoteText};
  }else if(!remoteSha)lastRemote=null;
  const action=decide(b,localHash,remoteSha,remoteHash);
  await checkUnchanged(localHash);
  if(mode==='remote'){
   if(!remoteSha)throw failure('Aucune sauvegarde distante à télécharger.','missing');
   if(!remoteText){remoteText=await readBlob(config,remoteSha)}
   download(o.id+'-github-'+remoteSha.slice(0,8)+'.json',remoteText);
   show('dirty','Copie distante téléchargée ; aucune donnée modifiée.');return;
  }
  if(mode==='pull'||(action==='pull'&&(mode==='sync'||mode==='auto'&&safeAutoPull()))){
   if(!remoteSha)throw failure('Aucune sauvegarde distante à récupérer.','missing');
   if(mode==='pull'&&!confirm('Récupérer la version GitHub ? La copie locale sera conservée dans une sauvegarde de sécurité avant le remplacement.'))return;
   if(o.hasEditor?.())throw failure('Fermer la fiche ou le formulaire en cours avant de récupérer GitHub.','dirty');
   const doc=remoteDoc||o.validate(JSON.parse(await readBlob(config,remoteSha)));
   await checkUnchanged(localHash);
   await protect(key,before);
   await checkUnchanged(localHash);
   if(mode==='auto'&&!safeAutoPull())throw failure('Une version GitHub est disponible ; récupérer après avoir terminé la saisie.','dirty');
   // L'adaptateur applique et persiste la nouvelle copie, puis rend son état effectivement chargé.
   const applied=await o.apply(doc,before);
   await markSuccess(remoteSha,await digest(applied),'',editAt);
   return;
  }
  if(mode==='push'||action==='push'){
   if(mode==='push'&&!confirm(remoteSha?'Envoyer cette copie locale et remplacer la version GitHub ? L’ancienne version restera dans l’historique GitHub.':'Créer '+config.path+' dans le dépôt privé avec cette copie locale ?'))return;
   if(mode!=='push'&&action!=='push')return;
   if(mode!=='push'&&(b?.editSignal===editAt||!o.nonempty?.(JSON.parse(before)))){show('dirty','Copie locale à vérifier : choisir explicitement « Envoyer cette copie » avant tout remplacement.');return}
   // Ne jamais réécrire un fichier supprimé sans une décision explicite.
   await checkUnchanged(localHash);
   await o.flush(before);
   await checkUnchanged(localHash);
   const result=await upload(config,remoteSha,before,o.name);
   await markSuccess(result.sha,localHash,result.commit,editAt);return;
  }
  if(action==='equal'){await markSuccess(remoteSha,localHash,'',editAt);return}
  if(action==='pull'){show('dirty','Une version GitHub est disponible. Ouvrir GitHub pour la récupérer.');return}
  if(action==='conflict'||action==='setup'||action==='deleted'||action==='missing'){
   const messages={conflict:'Conflit : les deux copies ont changé. Télécharger et comparer avant de choisir.',setup:'Première connexion : choisir explicitement la copie à conserver.',deleted:'Le fichier distant a disparu. Aucune recréation automatique.',missing:'Aucun fichier distant. Envoyer la copie locale pour initialiser.'};
   show(action==='conflict'||action==='deleted'?'error':'dirty',messages[action]);return;
  }
 }
 async function run(mode='sync'){
  if(!ready){show('dirty','Application en cours d’initialisation');return}
  if(mode==='auto'&&(!saved.auto||dialog?.open||foreign))return;
  if(busy)return;
  busy=true;show('busy','Vérification en cours…');
  try{
   if(navigator.locks){await navigator.locks.request(key,{ifAvailable:true},async lock=>{if(!lock)throw failure('Une autre fenêtre synchronise déjà cette application.','conflict');await core(mode)})}
   else await core(mode);
  }catch(e){show(e.code==='offline'?'offline':e.code==='dirty'?'dirty':'error',e.message||'Synchronisation impossible.');}
  finally{busy=false;initial=false;updateDialog()}
 }
 function updateDialog(){
  if(!dialog)return;
  for(const b of dialog.querySelectorAll('button[data-mode]'))b.disabled=busy;
  dialog.querySelector('[data-bg-status]').textContent=statusText;
 }
 function open(){
  if(!ready){alert('Attendre la fin du chargement local.');return}
  if(!dialog){
   dialog=document.createElement('dialog');dialog.id='bg-shared-sync';dialog.style.cssText='max-width:min(94vw,530px);width:100%;max-height:90dvh;overflow:auto;border:1px solid #87909a;border-radius:12px;padding:20px;box-sizing:border-box;color:var(--text,#1d2730);background:var(--panel,#fff)';
   dialog.innerHTML='<form style="display:grid;gap:12px"><strong style="font-size:1.15rem">Synchronisation GitHub</strong><p style="margin:0" data-bg-status role="status"></p><label>Propriétaire<input name="owner" required></label><label>Dépôt privé<input name="repo" required></label><label>Branche<input name="branch" required></label><label>Fichier JSON<input name="path" required readonly></label><label>Jeton GitHub (session de cet appareil)<input type="password" name="token" autocomplete="off"></label><label style="display:flex;gap:8px;align-items:center"><input name="auto" type="checkbox"> Synchroniser automatiquement après les modifications</label><small>Première connexion : choisir la copie correcte. En cas de conflit, télécharger les deux versions avant de choisir. Aucun jeton dans le code. Les PDF et images externes ne sont pas inclus.</small><div style="display:flex;gap:8px;flex-wrap:wrap"><button type="submit" data-mode="sync">Synchroniser</button><button type="submit" data-mode="pull">Récupérer GitHub</button><button type="submit" data-mode="push">Envoyer cette copie</button></div><div style="display:flex;gap:8px;flex-wrap:wrap"><button type="button" data-local>Copie locale JSON</button><button type="submit" data-mode="remote">Copie GitHub JSON</button><button type="button" data-safety>Copie avant remplacement</button></div><div style="display:flex;gap:8px;flex-wrap:wrap"><button type="button" data-forget>Déconnecter GitHub</button><button type="button" data-close>Fermer</button></div></form>';
   for(const l of dialog.querySelectorAll('label'))if(!l.style.display)l.style.cssText='display:grid;gap:4px';
   for(const x of dialog.querySelectorAll('input:not([type=checkbox])'))x.style.cssText='width:100%;box-sizing:border-box;padding:8px;color:inherit;background:transparent;border:1px solid #999;border-radius:5px';
   for(const x of dialog.querySelectorAll('button'))x.style.cssText='padding:8px 10px;border:1px solid #89939d;border-radius:6px;background:transparent;color:inherit;cursor:pointer';
   document.body.append(dialog);
   const f=dialog.querySelector('form');
   f.addEventListener('submit',async e=>{
    e.preventDefault();e.stopPropagation();
    if(busy)return;const fd=new FormData(f),newConfig={owner:String(fd.get('owner')||'').trim(),repo:String(fd.get('repo')||'').trim(),branch:String(fd.get('branch')||'').trim(),path:config.path};
    try{
     if(!configValid(newConfig))throw Error('Configuration invalide.');
     assertScope();
     if(fd.get('token'))setToken(String(fd.get('token')).trim());
     config=newConfig;saveMeta({auto:!!fd.get('auto')});
     f.elements.token.value='';f.elements.token.placeholder=token()?'Jeton chargé pour cette session':'github_pat_…';
     await run(e.submitter?.dataset.mode||'sync');
    }catch(err){show('error',err.message)}
   });
   f.querySelector('[data-close]').onclick=()=>dialog.close();
   f.querySelector('[data-local]').onclick=()=>{try{download(o.id+'-local-'+now().slice(0,10)+'.json',local())}catch(e){show('error',e.message)}};
   f.querySelector('[data-safety]').onclick=async()=>{try{const p=await previous(key);if(!p)throw Error('Aucune copie avant remplacement disponible.');download(o.id+'-avant-remplacement.json',p.text)}catch(e){show('error',e.message)}};
   f.querySelector('[data-forget]').onclick=()=>{setToken('');try{assertScope();saveMeta({auto:false})}catch{}f.elements.token.value='';f.elements.token.placeholder='github_pat_…';show('dirty','Déconnecté ; les données locales sont conservées.')};
   dialog.addEventListener('close',()=>schedule(1000));
  }
  const f=dialog.querySelector('form');
  for(const k of ['owner','repo','branch','path'])f.elements[k].value=config[k];
  f.elements.token.value='';f.elements.token.placeholder=token()?'Jeton chargé pour cette session':'github_pat_…';f.elements.auto.checked=!!saved.auto;
  updateDialog();if(!dialog.open)dialog.showModal();
 }
 function start(){
  if(ready)return;ready=true;initial=true;
  // Détection des autres fenêtres de la même application.
  for(const event of ['pointerdown','keydown','input'])document.addEventListener(event,()=>{interacted=true},{capture:true});
  addEventListener('storage',e=>{if(e.key===key||e.key===signalKey){foreign=true;show('error','Autre fenêtre modifiée ; rouvrir cette application avant de synchroniser.')}});
  addEventListener('online',()=>{refresh();schedule(1000)});
  addEventListener('offline',()=>show('offline','Hors connexion — données locales conservées'));
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)schedule(1000)});
  poll=setInterval(()=>{if(!document.hidden&&saved.auto&&!busy&&!dialog?.open)run('auto')},60000);
  if(saved.auto&&token()&&navigator.onLine)run('auto');else refresh();
 }
 return {start,mark,refresh,open,run,ready:()=>ready};
}
root.BGSync={create,decide,digest};
if(typeof module!=='undefined'&&module.exports)module.exports=root.BGSync;
})(typeof window!=='undefined'?window:globalThis);
