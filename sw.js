const CACHE='flowmap-shell-v1.0.1';
const ASSETS=[
  './','./index.html','./styles.css?v=1.0.1','./finance-engine-1.0.5.js','./app.js?v=1.0.1','./manifest.webmanifest?v=1.0.1','./version.json',
  './icons/flowmap-64.png?v=1.0.1','./icons/flowmap-192.png?v=1.0.1','./icons/flowmap-512.png?v=1.0.1','./icons/apple-touch-icon.png?v=1.0.1','./icons/flowmap-mark.png?v=1.0.1'
];

self.addEventListener('install',event=>{
  event.waitUntil(caches.open(CACHE).then(cache=>cache.addAll(ASSETS.map(path=>new Request(path,{cache:'reload'})))).then(()=>self.skipWaiting()));
});

self.addEventListener('activate',event=>{
  event.waitUntil(
    caches.keys()
      .then(keys=>Promise.all(keys.filter(k=>k.startsWith('flowmap-shell-')&&k!==CACHE).map(k=>caches.delete(k))))
      .then(()=>self.clients.claim())
  );
});

async function matchShell(request){return (await caches.open(CACHE)).match(request)}
function networkFirst(request){
  return fetch(request,{cache:'no-store'}).then(response=>{
    if(response&&response.ok){
      const copy=response.clone();caches.open(CACHE).then(cache=>cache.put(request,copy));
    }
    return response;
  }).catch(()=>matchShell(request));
}

self.addEventListener('fetch',event=>{
  if(event.request.method!=='GET')return;
  const url=new URL(event.request.url);
  if(url.pathname.endsWith('/version.json')||url.pathname.endsWith('version.json')){
    event.respondWith(fetch(event.request,{cache:'no-store'}));return;
  }
  if(event.request.mode==='navigate'){
    event.respondWith(networkFirst(event.request).then(r=>r||matchShell('./index.html').then(x=>x||matchShell('./'))));return;
  }
  const isCore=url.origin===self.location.origin&&(
    url.pathname.endsWith('/app.js')||url.pathname.endsWith('/finance-engine-1.0.5.js')||url.pathname.endsWith('/styles.css')
  );
  if(isCore){event.respondWith(networkFirst(event.request));return}
  event.respondWith(matchShell(event.request).then(cached=>cached||fetch(event.request).then(response=>{
    if(response&&response.ok&&url.origin===self.location.origin){const copy=response.clone();caches.open(CACHE).then(cache=>cache.put(event.request,copy))}
    return response;
  })));
});
