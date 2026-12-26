// Guarda o app no aparelho para abrir sem internet e o atualiza em segundo plano.
const C='encomendas3d-v1',A=['./','icone.png'];
self.addEventListener('install',e=>e.waitUntil(caches.open(C).then(c=>c.addAll(A.map(u=>new Request(u,{cache:'reload'})))).then(()=>self.skipWaiting())));
self.addEventListener('activate',e=>e.waitUntil(self.clients.claim()));
self.addEventListener('fetch',e=>{
  const r=e.request;
  if(r.method!=='GET'||new URL(r.url).origin!==location.origin)return;
  const key=r.mode==='navigate'?'./':r;
  e.respondWith(caches.open(C).then(async c=>{
    const old=await c.match(key);
    // no-cache: confere com o servidor em vez de usar a cópia de até 10 minutos do navegador.
    const net=fetch(r.url,{cache:'no-cache'}).then(async n=>{if(n.ok)await c.put(key,n.clone());return n});
    if(old){e.waitUntil(net.catch(()=>{}));return old}
    return net;
  }));
});
