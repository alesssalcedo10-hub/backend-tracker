'use strict';
const http = require('node:http');
const { timingSafeEqual, createHash, randomUUID } = require('node:crypto');
const {createPush}=(()=>{
'use strict';
const { createSign } = require('node:crypto');

// Credencial exclusiva del servidor. Nunca se incluye en el APK ni en Git.
function createPush({ serviceAccount, fetchImpl = fetch, now = Date.now, databaseAccess = false } = {}) {
  if (!serviceAccount || !/^[a-z][a-z0-9-]{4,62}$/.test(serviceAccount.project_id || '') ||
      !String(serviceAccount.client_email || '').endsWith('.iam.gserviceaccount.com') ||
      !serviceAccount.private_key) throw Error('Configurar cuenta de servicio FCM');
  let accessToken, expiresAt = 0, pending;
  async function authenticate() {
    if (accessToken && now() < expiresAt) return accessToken;
    if (pending) return pending;
    pending = (async () => {
      const seconds = Math.floor(now() / 1000);
      const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
      const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({
        iss: serviceAccount.client_email,
        scope: 'https://www.googleapis.com/auth/firebase.messaging' + (databaseAccess ? ' https://www.googleapis.com/auth/firebase.database https://www.googleapis.com/auth/userinfo.email' : ''),
        aud: 'https://oauth2.googleapis.com/token', iat: seconds, exp: seconds + 3600,
      })}`;
      const signature = createSign('RSA-SHA256').update(unsigned).sign(serviceAccount.private_key, 'base64url');
      const response = await fetchImpl('https://oauth2.googleapis.com/token', {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${signature}` }),
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) throw Error('No se pudo autorizar FCM');
      const data = await response.json();
      if (!data.access_token || !(Number(data.expires_in) > 120)) throw Error('Respuesta OAuth invalida');
      accessToken = data.access_token; expiresAt = now() + (Number(data.expires_in) - 120) * 1000;
      return accessToken;
    })().finally(() => { pending = undefined; });
    return pending;
  }
  return {
    accessToken: authenticate,
    async send({ token, eventId, photoReady = false, photoSkipped = false }) {
      if (typeof token !== 'string' || token.length < 20 || token.length > 4096 ||
          typeof eventId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(eventId)) throw Error('Destino o evento invalido');
      const bearer = await authenticate();
      const response = await fetchImpl(`https://fcm.googleapis.com/v1/projects/${serviceAccount.project_id}/messages:send`, {
        method: 'POST', headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: {
          token,
          notification: { title: 'Aless · Movimiento detectado', body: photoReady ? 'El robot detectó movimiento. Abre la app para ver la fotografía.' : photoSkipped ? 'Movimiento detectado mientras mirabas el vídeo en vivo. No se guardó fotografía.' : 'El robot detectó movimiento. La fotografía todavía no está disponible.' },
          data: { eventId, type: 'robot_motion', photoReady: String(photoReady) },
          android: { priority: 'HIGH', ttl: '300s', notification: { channel_id: 'robot_alerts', tag: eventId, sound: 'default' } },
        } }), signal: AbortSignal.timeout(10000),
      });
      if (response.status === 401) { accessToken = undefined; expiresAt = 0; }
      const data = await response.json().catch(() => ({}));
      if (response.ok) return { sent: true, name: data.name };
      const unregistered = data.error?.details?.some(d => d.errorCode === 'UNREGISTERED') === true;
      return { sent: false, unregistered, retryable: response.status === 401 || response.status === 429 || response.status >= 500 };
    },
  };
}
return {createPush};

})();
const {createAlerts}=(()=>{
'use strict';
// El robot consulta este estado aunque la app esté cerrada.
function createAlerts({store,push,now=Date.now,isLive=()=>false}) {
  let queue=Promise.resolve(),lastScan=0,lastCapture=null;
  const serial=fn=>{const task=queue.then(fn);queue=task.catch(()=>{});return task;};
  async function notify(id,alert,token) {
    if(alert.notificado || !token || !push) return;
    const result=await push.send({token,eventId:id,photoReady:!!alert.foto,photoSkipped:alert.captura_omitida===true});
    if(result.sent) {alert.notificado=true;await store.write(`remoto/alertas/${id}`,alert);}
    if(result.unregistered) await store.write('remoto/token',null);
  }
  return {
    scan:()=>serial(async()=>{
      if(now()-lastScan<3000)return lastCapture;
      lastScan=now();
      const events=await store.read('eventos',{orderBy:JSON.stringify('fecha_ms'),startAt:String(now()-120000),limitToLast:'20'})||{};
      const [control, token]=await Promise.all([store.read('control'),store.read('remoto/token')]);
      let capture=null;
      for(const [id,event] of Object.entries(events).sort((a,b)=>b[1].fecha_ms-a[1].fecha_ms)){
        if(!/^[A-Za-z0-9_-]{1,128}$/.test(id)||!['movimiento','captura'].includes(event.tipo)||event.fecha_ms<now()-120000||event.fecha_ms>now()+5000)continue;
        let alert=await store.read(`remoto/alertas/${id}`);
        if(!alert){
          if(!control?.vigilancia || event.fecha_ms < control.revision)continue;
          alert={fecha_ms:event.fecha_ms,tipo:event.tipo,creada_ms:now(),notificado:false};
          await store.write(`remoto/alertas/${id}`,alert);
        }
        // En vivo solo se registra el evento y se avisa; no se archivan fotogramas.
        if(isLive() && !alert.foto && !alert.captura_omitida){
          alert.captura_omitida=true;alert.motivo_sin_foto='video_en_vivo';
          await store.write(`remoto/alertas/${id}`,alert);
        }
        if(!isLive() && !alert.foto && !alert.captura_omitida && now()-alert.creada_ms<60000)capture=capture||id;
        if(alert.foto || alert.captura_omitida || now()-alert.creada_ms>=15000) await notify(id,alert,token);
      }
      lastCapture=capture;return capture;
    }),
    photo:(id,bytes)=>serial(async()=>{
      if(!/^[A-Za-z0-9_-]{1,128}$/.test(id))return false;
      const alert=await store.read(`remoto/alertas/${id}`);
      if(!alert||alert.captura_omitida||isLive()||now()-alert.creada_ms>60000)return false;
      if(!alert.foto){alert.foto=bytes.toString('base64');alert.capturada_ms=now();await store.write(`remoto/alertas/${id}`,alert);}
      if(lastCapture===id)lastCapture=null;
      await notify(id,alert,await store.read('remoto/token'));
      return true;
    }),
  };
}
return {createAlerts};

})();

function equal(a, b) {
  return !!b && timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
}
function firebaseStore(env) {
  let token = '', refresh = env.FIREBASE_REFRESH_TOKEN, expires = 0, authTask;
  async function auth() {
    if (token && Date.now() < expires) return;
    if (authTask) return authTask;
    authTask = (async () => {
      const r = await fetch(`https://securetoken.googleapis.com/v1/token?key=${encodeURIComponent(env.FIREBASE_API_KEY)}`, {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refresh }), signal: AbortSignal.timeout(8000),
      });
      if (!r.ok) throw Error('Firebase authentication unavailable');
      const data = await r.json();
      if (data.user_id !== env.FIREBASE_UID || !data.id_token || !data.refresh_token) throw Error('Identity mismatch');
      token = data.id_token; refresh = data.refresh_token; expires = Date.now() + (Number(data.expires_in) - 120) * 1000;
    })().finally(() => { authTask = null; });
    return authTask;
  }
  async function request(path, method = 'GET', body, query = {}) {
    await auth();
    const base = env.FIREBASE_DATABASE;
    if (!/^https:\/\/[a-z0-9-]+\.(firebaseio\.com|firebasedatabase\.app)$/.test(base)) throw Error('Invalid database');
    const params = new URLSearchParams({auth:token,...query});
    const url = `${base}/usuarios/${encodeURIComponent(env.FIREBASE_UID)}/robots/guardian-01/${path}.json?${params}`;
    const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(8000) });
    if (r.status === 401) { token = ''; expires = 0; }
    if (!r.ok) throw Error('Database unavailable');
    return r.json();
  }
  return { read: (path, query) => request(path, 'GET', undefined, query), write: (path, value) => request(path, 'PUT', value) };
}

function adminStore(env,push) {
  if(!/^https:\/\/[a-z0-9-]+\.(firebaseio\.com|firebasedatabase\.app)$/.test(env.FIREBASE_DATABASE))throw Error('Invalid database');
  async function call(path,method,body,query={}) {
    const params=new URLSearchParams(query);
    const response=await fetch(`${env.FIREBASE_DATABASE}/usuarios/${encodeURIComponent(env.FIREBASE_UID)}/robots/guardian-01/${path}.json?${params}`,{method,headers:{Authorization:`Bearer ${await push.accessToken()}`,'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(10000)});
    if(!response.ok)throw Error('Database unavailable');return response.json();
  }
  return {read:(path,q)=>call(path,'GET',undefined,q),write:(path,value)=>call(path,'PUT',value)};
}
function createServer({ env = process.env, store, now = Date.now, push } = {}) {
  if(!push && env.FIREBASE_SERVICE_ACCOUNT)push=createPush({serviceAccount:JSON.parse(env.FIREBASE_SERVICE_ACCOUNT),databaseAccess:true});
  store=store || (push?adminStore(env,push):firebaseStore(env));
  const alerts=push?createAlerts({store,push,now,isLive:()=>viewUntil>now()}):null;
  let captureId=null;
  let scanning = false, lastScanStart = -Infinity;
  function scanInBackground() {
    if(!alerts || scanning || now()-lastScanStart<3000)return;
    scanning=true;lastScanStart=now();
    alerts.scan().then(id=>{captureId=id;}).catch(()=>{captureId=null;})
      .finally(()=>{scanning=false;});
  }
  // Reenvía únicamente al servicio GPS de este proyecto. El borrado exige el acuse de la misma muestra.
  let sincronizando = false;
  async function enviarUbicaciones() {
    if (sincronizando) return;
    sincronizando = true;
    try {
      const pendientes = await store.read('remoto/gpsPendiente', {orderBy:'"$key"', limitToFirst:'25'}) || {};
      for (const [key, sample] of Object.entries(pendientes).sort(([a],[b]) => a.localeCompare(b))) {
        const r = await fetch('https://backend-tracker-2.onrender.com/api/ubicacion', {
          method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(sample),
          signal:AbortSignal.timeout(10000)
        });
        if (!r.ok || (await r.json()).muestra_id !== sample.muestra_id) break;
        await store.write('remoto/gpsPendiente/' + key, null);
      }
    } catch { /* La muestra sigue en Firebase hasta recibir la confirmación. */ }
    finally { sincronizando = false; }
  }
  let viewers = 0;
  let frame, frameAt = 0, viewUntil = 0, deviceAt = 0, motorCapable = false;
  let drive = { direction: 'stop', id: randomUUID(), expiresAt: 0 };
  let modeQueue = Promise.resolve();
  let lastDriveSeq = 0;
  let patrol = false, boot = '', patrolUntil = Infinity;

  function json(res, code, data) { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(data)); }
  async function body(req, max) {
    const parts = []; let size = 0;
    for await (const chunk of req) { size += chunk.length; if (size > max) throw Error('too large'); parts.push(chunk); }
    return Buffer.concat(parts);
  }
  const online = () => deviceAt > 0 && now() - deviceAt < 3000;
  const motorEnabled = () => env.MOTORS_ENABLED === 'true' && motorCapable && online();
  const server = http.createServer(async (req, res) => {
    try {
      const path = new URL(req.url, 'http://localhost').pathname;
      if (path === '/health' && req.method === 'GET') return json(res, 200, { service: 'Aless Robot', version: 6 });
      const device = path.startsWith('/device/');
      const expected = device ? env.ROBOT_DEVICE_TOKEN : env.ROBOT_OWNER_TOKEN;
      const auth = req.headers.authorization || '';
      if (!expected || expected.length < 32 || !equal(auth, `Bearer ${expected}`)) return json(res, 401, { error: 'Acceso no autorizado' });
      if (path === '/device/poll' && req.method === 'POST') {
        const b = JSON.parse((await body(req, 2048)).toString());
        const session = typeof b.patrolBoot === 'string' ? b.patrolBoot : '';
        if (!online() || boot !== session || !session || now() >= patrolUntil) patrol = false;
        boot = session;
        deviceAt = now(); motorCapable = b.motorWatchdog === 'local-800ms-v1';
        if (patrol && motorEnabled()) return json(res, 200, { video: viewUntil > now(), direction: 'patrol', commandId: randomUUID(), remainingMs: 800 });
        return json(res, 200, { video: viewUntil > now(), direction: motorEnabled() && drive.expiresAt > now() ? drive.direction : 'stop', commandId: drive.id, remainingMs: Math.max(0, Math.min(800, drive.expiresAt - now())) });
      }
      if (path === '/device/camera-state' && req.method === 'GET') {
        scanInBackground();
        const live=viewUntil>now();
        return json(res, 200, { video: live, captureId:live?null:captureId, mode:live?'live':'automatic' });
      }
      if (path === '/device/frame' && req.method === 'POST') {
        if (!String(req.headers['content-type']).startsWith('image/jpeg')) return json(res, 415, { error: 'JPEG required' });
        const bytes = await body(req, 200000);
        if (bytes.length < 4 || bytes[0] !== 255 || bytes[1] !== 216 || bytes.at(-2) !== 255 || bytes.at(-1) !== 217) return json(res, 400, { error: 'Invalid JPEG' });
        frame = bytes; frameAt = now();
        const id=req.headers['x-capture-id'];
        if(alerts && typeof id==='string' && viewUntil<=now()){
          const saved=await alerts.photo(id,bytes);
          if(!saved)return json(res,409,{error:'Captura vencida'});
          if(captureId===id)captureId=null;
        }
        return json(res, 200, { received: true });
      }
      if (device) return json(res, 404, { error: 'Ruta no disponible' });
      if(path==='/api/ubicacion-respaldo' && req.method==='POST') {
        const b=JSON.parse((await body(req,4096)).toString());
        const fecha=Date.parse(b.fecha_hora);
        if (!/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(b.muestra_id) ||
            !/^[A-Za-z0-9_-]{1,80}$/.test(b.dispositivo_id) || !Number.isFinite(fecha) ||
            !Number.isFinite(b.latitud) || Math.abs(b.latitud)>90 || !Number.isFinite(b.longitud) || Math.abs(b.longitud)>180)
          return json(res,400,{error:'Muestra inválida'});
        const key=String(fecha).padStart(13,'0')+'_'+b.muestra_id;
        await store.write('remoto/gpsPendiente/'+key,b);
        return json(res,201,{muestra_id:b.muestra_id, almacenamiento:'firebase'});
      }
      if(path==='/api/push-token' && req.method==='POST') {
        if(!alerts)return json(res,503,{error:'Notificaciones pendientes de configurar'});
        const b=JSON.parse((await body(req,5000)).toString());
        if(typeof b.token!=='string'||b.token.length<20||b.token.length>4096)return json(res,400,{error:'Token invalido'});
        await store.write('remoto/token',b.token);return json(res,200,{registered:true});
      }
      if(path.startsWith('/api/photo/') && req.method==='GET') {
        const id=path.slice('/api/photo/'.length);
        if(!/^[A-Za-z0-9_-]{1,128}$/.test(id))return json(res,400,{error:'Evento invalido'});
        const alert=await store.read(`remoto/alertas/${id}`);
        if(!alert?.foto)return json(res,404,{error:'Fotografia no disponible'});
        res.writeHead(200,{'Content-Type':'image/jpeg','Cache-Control':'no-store'});return res.end(Buffer.from(alert.foto,'base64'));
      }
      if (path === '/api/history' && req.method === 'GET') {
        const before = new URL(req.url,'http://localhost').searchParams.get('before');
        if(before && !/^[A-Za-z0-9_-]{1,160}$/.test(before)) return json(res,400,{error:'Cursor invalido'});
        // Los IDs del firmware son aleatorios: no representan el orden de captura.
        const raw = await store.read('eventos') || {};
        const stamp = value => Number.isFinite(Number(value?.fecha_ms)) ? Number(value.fecha_ms) : 0;
        const sorted = Object.entries(raw).filter(([,value])=>value && typeof value==='object')
          .sort(([a,av],[b,bv])=>stamp(bv)-stamp(av)||(a<b?1:a>b?-1:0));
        const cursor = before ? sorted.findIndex(([id])=>id===before) : -1;
        if(before && cursor<0)return json(res,400,{error:'Actualiza el historial para continuar'});
        const remaining=sorted.slice(cursor+1);
        const items=remaining.slice(0,30).map(([id,data])=>({...data,id}));
        return json(res,200,{items,next:remaining.length>30?items.at(-1).id:null,total:sorted.length});
      }
      if (path === '/api/status' && req.method === 'GET') {
        const [state, ack, control] = await Promise.all(['estado', 'funcionamiento', 'control'].map(p => store.read(p)));
        return json(res, 200, { state, ack, control, serverTime: now(), cameraAgeMs: frameAt ? now() - frameAt : null, cameraMode:viewUntil>now()?'live':'automatic', automaticPhotos:viewUntil<=now(), patrolAvailable: !!boot && motorEnabled(), patrolActive: patrol && motorEnabled(), motorsEnabled: motorEnabled(), deviceOnline: online() });
      }
      if (path === '/api/vigilance' && req.method === 'POST') {
        const b = JSON.parse((await body(req, 2048)).toString());
        if (typeof b.enabled !== 'boolean') return json(res, 400, { error: 'enabled debe ser booleano' });
        const task = modeQueue.then(async () => {
          const old = await store.read('control');
          const revision = Math.max(now(), (old?.revision || 0) + 1);
          await store.write('control', { vigilancia: b.enabled, revision, actualizado_ms: { '.sv': 'timestamp' } });
          return { revision, enabled: b.enabled };
        });
        modeQueue = task.catch(() => {});
        return json(res, 200, await task);
      }
      if (path === '/api/view' && req.method === 'POST') {
        const b = JSON.parse((await body(req, 1024)).toString());
        viewUntil = b.enabled === true ? now() + 15000 : 0;
        return json(res, 200, { active: viewUntil > now() });
      }
      if (path === '/api/stream' && req.method === 'GET') {
        if (viewers >= 3) return json(res, 429, {error:'Demasiadas vistas abiertas'});
        viewers++;
        res.writeHead(200, {'Content-Type':'multipart/x-mixed-replace; boundary=alessframe', 'Cache-Control':'no-store', 'X-Accel-Buffering':'no'});
        res.flushHeaders();
        let sent = -1, blocked = false, closed = false;
        const started = now();
        const cleanup = () => { if(closed)return; closed=true; viewers--; clearInterval(tick); };
        res.on('close',cleanup);
        res.on('error',cleanup);
        res.on('drain',()=>{blocked=false;});
        const tick = setInterval(()=>{
          if(closed)return;
          if(viewUntil <= now() || now()-Math.max(frameAt,started)>10000){res.end();cleanup();return;}
          if(blocked || !frame || frameAt===sent || now()-frameAt>5000)return;
          sent=frameAt;
          const head=Buffer.from('--alessframe\r\nContent-Type: image/jpeg\r\nContent-Length: '+frame.length+'\r\nX-Frame-Time: '+frameAt+'\r\n\r\n');
          blocked=!res.write(Buffer.concat([head,frame,Buffer.from('\r\n')]));
        },100);
        return;
      }
      if (path === '/api/frame' && req.method === 'GET') {
        if (!frame || now() - frameAt > 5000) return json(res, 503, { error: 'Camara sin imagen reciente' });
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store', 'X-Frame-Time': String(frameAt) }); return res.end(frame);
      }
      if (path === '/api/drive' && req.method === 'POST') {
        const b = JSON.parse((await body(req, 1024)).toString());
        if (!['stop','forward','backward','left','right','patrol'].includes(b.direction)) return json(res, 400, { error: 'Direccion invalida' });
        if (!Number.isSafeInteger(b.sequence) || b.sequence <= lastDriveSeq) return json(res, 409, { error: 'Orden de movimiento antigua' });
        lastDriveSeq = b.sequence;
        if (b.direction !== 'stop' && !motorEnabled()) return json(res, 409, { error: 'Motores sin habilitar o robot desconectado' });
        if (b.direction === 'patrol' && !boot) return json(res, 409, {error:'Actualiza el firmware del ESP32 principal'});
        if (b.durationMs !== undefined && (!Number.isInteger(b.durationMs) || b.durationMs < 100 || b.durationMs > 30000)) return json(res,400,{error:'Duración inválida'});
        patrolUntil = b.durationMs ? now()+b.durationMs : Infinity;
        patrol = b.direction === 'patrol';
        drive = { direction: patrol ? 'stop' : b.direction, id: randomUUID(), expiresAt: b.direction === 'stop' ? 0 : now() + 800 };
        return json(res, 200, { accepted: true, commandId: drive.id });
      }
      return json(res, 404, { error: 'Ruta no disponible' });
    } catch (e) {
      return json(res, e instanceof SyntaxError ? 400 : 503, { error: e instanceof SyntaxError ? 'Datos invalidos' : 'Servicio temporalmente no disponible' });
    }
  });
  server.requestTimeout = 10000; server.headersTimeout = 10000;
  const gpsTimer = setInterval(enviarUbicaciones, 30000);
  gpsTimer.unref();
  server.on('close', () => clearInterval(gpsTimer));
  return server;
}
if (require.main === module) {
  const required = ['ROBOT_OWNER_TOKEN','ROBOT_DEVICE_TOKEN','FIREBASE_DATABASE','FIREBASE_UID','FIREBASE_API_KEY','FIREBASE_REFRESH_TOKEN'];
  if (required.some(k => !process.env[k])) throw Error('Configurar variables privadas del servidor');
  if (process.env.ROBOT_OWNER_TOKEN.length < 32 || process.env.ROBOT_DEVICE_TOKEN.length < 32 || process.env.ROBOT_OWNER_TOKEN === process.env.ROBOT_DEVICE_TOKEN) throw Error('Usar dos claves distintas de al menos 32 caracteres');
  createServer().listen(process.env.PORT || 3000, () => console.log('Aless Robot iniciado'));
}
module.exports = { createServer };