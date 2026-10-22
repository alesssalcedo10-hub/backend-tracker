'use strict';
const http = require('node:http');
const { timingSafeEqual, createHash, randomUUID } = require('node:crypto');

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

function createServer({ env = process.env, store = firebaseStore(env), now = Date.now } = {}) {
  let frame, frameAt = 0, viewUntil = 0, deviceAt = 0, motorCapable = false;
  let drive = { direction: 'stop', id: randomUUID(), expiresAt: 0 };
  let modeQueue = Promise.resolve();
  let lastDriveSeq = 0;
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
      if (path === '/health' && req.method === 'GET') return json(res, 200, { service: 'Aless Robot', version: 2 });
      const device = path.startsWith('/device/');
      const expected = device ? env.ROBOT_DEVICE_TOKEN : env.ROBOT_OWNER_TOKEN;
      const auth = req.headers.authorization || '';
      if (!expected || expected.length < 32 || !equal(auth, `Bearer ${expected}`)) return json(res, 401, { error: 'Acceso no autorizado' });
      if (path === '/device/poll' && req.method === 'POST') {
        const b = JSON.parse((await body(req, 2048)).toString());
        deviceAt = now(); motorCapable = b.motorWatchdog === 'local-800ms-v1';
        return json(res, 200, { video: viewUntil > now(), direction: motorEnabled() && drive.expiresAt > now() ? drive.direction : 'stop', commandId: drive.id, remainingMs: Math.max(0, Math.min(800, drive.expiresAt - now())) });
      }
      if (path === '/device/camera-state' && req.method === 'GET') return json(res, 200, { video: viewUntil > now() });
      if (path === '/device/frame' && req.method === 'POST') {
        if (!String(req.headers['content-type']).startsWith('image/jpeg')) return json(res, 415, { error: 'JPEG required' });
        const bytes = await body(req, 200000);
        if (bytes.length < 4 || bytes[0] !== 255 || bytes[1] !== 216 || bytes.at(-2) !== 255 || bytes.at(-1) !== 217) return json(res, 400, { error: 'Invalid JPEG' });
        frame = bytes; frameAt = now(); return json(res, 200, { received: true });
      }
      if (device) return json(res, 404, { error: 'Ruta no disponible' });
      if (path === '/api/history' && req.method === 'GET') {
        const before = new URL(req.url,'http://localhost').searchParams.get('before');
        if(before && !/^[A-Za-z0-9_-]{1,160}$/.test(before)) return json(res,400,{error:'Cursor invalido'});
        const query = {orderBy:JSON.stringify('$key'),limitToLast:before?'52':'51',...(before?{endAt:JSON.stringify(before)}:{})};
        const raw = await store.read('eventos',query) || {};
        const sorted = Object.entries(raw).filter(([id])=>!before||id<before).sort(([a],[b])=>a<b?1:a>b?-1:0);
        const items=sorted.slice(0,50).map(([id,data])=>({id,...data}));
        return json(res,200,{items,next:sorted.length>50?items.at(-1).id:null});
      }
      if (path === '/api/status' && req.method === 'GET') {
        const [state, ack, control] = await Promise.all(['estado', 'funcionamiento', 'control'].map(p => store.read(p)));
        return json(res, 200, { state, ack, control, serverTime: now(), cameraAgeMs: frameAt ? now() - frameAt : null, motorsEnabled: motorEnabled(), deviceOnline: online() });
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
      if (path === '/api/frame' && req.method === 'GET') {
        if (!frame || now() - frameAt > 5000) return json(res, 503, { error: 'Camara sin imagen reciente' });
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store', 'X-Frame-Time': String(frameAt) }); return res.end(frame);
      }
      if (path === '/api/drive' && req.method === 'POST') {
        const b = JSON.parse((await body(req, 1024)).toString());
        if (!['stop','forward','backward','left','right'].includes(b.direction)) return json(res, 400, { error: 'Direccion invalida' });
        if (!Number.isSafeInteger(b.sequence) || b.sequence <= lastDriveSeq) return json(res, 409, { error: 'Orden de movimiento antigua' });
        lastDriveSeq = b.sequence;
        if (b.direction !== 'stop' && !motorEnabled()) return json(res, 409, { error: 'Motores sin habilitar o robot desconectado' });
        drive = { direction: b.direction, id: randomUUID(), expiresAt: b.direction === 'stop' ? 0 : now() + 800 };
        return json(res, 200, { accepted: true, commandId: drive.id });
      }
      return json(res, 404, { error: 'Ruta no disponible' });
    } catch (e) {
      return json(res, e instanceof SyntaxError ? 400 : 503, { error: e instanceof SyntaxError ? 'Datos invalidos' : 'Servicio temporalmente no disponible' });
    }
  });
  server.requestTimeout = 10000; server.headersTimeout = 10000;
  return server;
}
if (require.main === module) {
  const required = ['ROBOT_OWNER_TOKEN','ROBOT_DEVICE_TOKEN','FIREBASE_DATABASE','FIREBASE_UID','FIREBASE_API_KEY','FIREBASE_REFRESH_TOKEN'];
  if (required.some(k => !process.env[k])) throw Error('Configurar variables privadas del servidor');
  if (process.env.ROBOT_OWNER_TOKEN.length < 32 || process.env.ROBOT_DEVICE_TOKEN.length < 32 || process.env.ROBOT_OWNER_TOKEN === process.env.ROBOT_DEVICE_TOKEN) throw Error('Usar dos claves distintas de al menos 32 caracteres');
  createServer().listen(process.env.PORT || 3000, () => console.log('Aless Robot iniciado'));
}
module.exports = { createServer };