'use strict';
// Calidad web · benchmark — servidor único: interfaz web, API, conector MCP y motor de medición.
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const db = require('./db');
const app = require('./app');
const { handleMcp, mcpEstado } = require('./mcp');

const PORT = +process.env.PORT || 10000;
const PASSWORD = process.env.APP_PASSWORD || '';
const SECRET = process.env.SESSION_SECRET || crypto.createHash('sha256').update('cw|' + PASSWORD + '|' + (process.env.MCP_TOKEN || '')).digest('hex');
const INDEX = fs.readFileSync(path.join(__dirname, 'index.html'));
let dbError = null;

// ---------- sesión (cookie firmada, 30 días) ----------
const sign = v => crypto.createHmac('sha256', SECRET).update(v).digest('base64url');
function makeCookie(nombre) {
  const payload = Buffer.from(JSON.stringify({ n: nombre, exp: Date.now() + 30 * 864e5 })).toString('base64url');
  return payload + '.' + sign(payload);
}
function readSession(req) {
  const m = (req.headers.cookie || '').match(/(?:^|;\s*)cw=([^;]+)/); if (!m) return null;
  const [p, s] = m[1].split('.'); if (!p || !s) return null;
  const good = sign(p); if (s.length !== good.length || !crypto.timingSafeEqual(Buffer.from(s), Buffer.from(good))) return null;
  try { const o = JSON.parse(Buffer.from(p, 'base64url').toString()); return o.exp > Date.now() ? o : null; } catch { return null; }
}
const intentos = new Map(); // ip -> [timestamps]
function limitar(ip) { const now = Date.now(); const l = (intentos.get(ip) || []).filter(t => now - t < 15 * 60e3); l.push(now); intentos.set(ip, l); return l.length > 10; }

// ---------- utilidades HTTP ----------
function send(res, code, obj, headers = {}) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify(obj));
}
async function body(req, max = 3e6) {
  let b = ''; for await (const c of req) { b += c; if (b.length > max) throw Object.assign(new Error('Petición demasiado grande'), { code: 413 }); }
  try { return b ? JSON.parse(b) : {}; } catch { throw Object.assign(new Error('JSON no válido'), { code: 400 }); }
}
const SEC = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin', 'x-frame-options': 'DENY', 'strict-transport-security': 'max-age=31536000',
  'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" };

const slug = s => (s || 'x').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'x';
async function uniq(col, base) { const ex = new Set(await db.ids(col)); let id = base, i = 2; while (ex.has(id)) id = base + '-' + i++; return id; }
function normUrl(u) { u = String(u || '').trim(); if (!/^https?:\/\//i.test(u)) u = 'https://' + u; const x = new URL(u); if (!/^https?:$/.test(x.protocol)) throw new Error('URL no válida'); x.hash = ''; return x.href; }
const host = u => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return u; } };
async function prefijo(nombre, pid) {
  const used = new Set((await db.list('entidades')).filter(e => e.proyectoId === pid).map(e => e.prefijo || e.nombre[0].toUpperCase()));
  const letters = nombre.normalize('NFD').replace(/[^A-Za-z]/g, '').toUpperCase();
  for (const c of [letters[0], letters.slice(0, 2), ...letters.split('')]) if (c && !used.has(c)) return c;
  return letters.slice(0, 3) || 'X';
}
async function addEntidad(pid, url, nombre, rol, autor) {
  const u = normUrl(url);
  const ents = (await db.list('entidades')).filter(e => e.proyectoId === pid);
  if (ents.some(e => normUrl(e.url) === u)) throw Object.assign(new Error('Esa URL ya está en el proyecto'), { code: 409 });
  const nmb = (nombre || '').trim().slice(0, 60) || host(u).replace(/\.[a-z]+$/, '').replace(/^./, c => c.toUpperCase());
  const id = await uniq('entidades', slug(nombre || host(u)));
  await db.set('entidades', id, { proyectoId: pid, nombre: nmb, url: u, estado: 'pendiente', creado: new Date().toISOString(), prefijo: await prefijo(nmb, pid) }, autor);
  if (rol === 'objetivo') await db.update('proyectos', pid, { objetivoId: id }, autor);
  return id;
}

// ---------- API ----------
async function api(req, res, url, user) {
  const p = url.pathname.replace(/^\/api/, ''), M = req.method, who = user?.n || null;
  if (p === '/login' && M === 'POST') {
    const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    if (limitar(ip)) return send(res, 429, { error: 'Demasiados intentos; espera unos minutos' });
    const b = await body(req, 5000);
    if (!PASSWORD) return send(res, 503, { error: 'Falta configurar APP_PASSWORD en Render' });
    const ok = typeof b.password === 'string' && b.password.length === PASSWORD.length && crypto.timingSafeEqual(Buffer.from(b.password), Buffer.from(PASSWORD));
    if (!ok) return send(res, 401, { error: 'Contraseña incorrecta' });
    const nombre = String(b.nombre || 'Equipo').trim().slice(0, 40) || 'Equipo';
    return send(res, 200, { ok: true, nombre }, { 'set-cookie': `cw=${makeCookie(nombre)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${30 * 86400}` });
  }
  if (p === '/logout' && M === 'POST') return send(res, 200, { ok: true }, { 'set-cookie': 'cw=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0' });
  if (!user) return send(res, 401, { error: 'Sesión no iniciada' });
  if (!db.ready()) return send(res, 503, { error: 'Base de datos no disponible: ' + (dbError || 'falta DATABASE_URL') });

  if (p === '/estado' && M === 'GET') {
    const [proyectos, entidades, analisis, crudo, costes] = await Promise.all(['proyectos', 'entidades', 'analisis', 'crudo', 'costes'].map(c => db.list(c)));
    return send(res, 200, { usuario: user.n, ia: !!process.env.ANTHROPIC_API_KEY, psi: !!process.env.PSI_KEY, proyectos, entidades, costes, tarifas: app.PRECIO, modelo: process.env.AI_MODEL || 'claude-sonnet-5-5',
      analisis: Object.fromEntries(analisis.map(a => [a.id, a])), crudo: Object.fromEntries(crudo.map(c => [c.id, app.crudoUI(c)])), jobs: app.enCurso() });
  }
  if (p === '/proyectos' && M === 'POST') {
    const b = await body(req); const nombre = String(b.nombre || '').trim().slice(0, 60); if (!nombre) return send(res, 400, { error: 'Falta el nombre' });
    normUrl(b.url);
    const pid = await uniq('proyectos', slug(nombre));
    await db.set('proyectos', pid, { nombre, objetivoId: null, creado: new Date().toISOString() }, who);
    await addEntidad(pid, b.url, '', 'objetivo', who);
    return send(res, 200, { id: pid });
  }
  let m;
  if ((m = p.match(/^\/proyectos\/([\w.-]+)$/)) && M === 'DELETE') {
    for (const e of (await db.list('entidades')).filter(e => e.proyectoId === m[1])) { await db.del('entidades', e.id); await db.del('analisis', e.id); await db.del('crudo', e.id); }
    await db.del('proyectos', m[1]); return send(res, 200, { ok: true });
  }
  if ((m = p.match(/^\/proyectos\/([\w.-]+)$/)) && M === 'PATCH') {
    const b = await body(req); const nombre = String(b.nombre || '').trim().slice(0, 60); if (!nombre) return send(res, 400, { error: 'Falta el nombre' });
    if (!(await db.get('proyectos', m[1]))) return send(res, 404, { error: 'No existe' });
    await db.update('proyectos', m[1], { nombre }, who); return send(res, 200, { ok: true });
  }
  if ((m = p.match(/^\/proyectos\/([\w.-]+)\/objetivo$/)) && M === 'POST') {
    const b = await body(req); await db.update('proyectos', m[1], { objetivoId: b.entidadId || null }, who); return send(res, 200, { ok: true });
  }
  if ((m = p.match(/^\/proyectos\/([\w.-]+)\/exportar$/)) && M === 'GET') {
    const proyecto = await db.get('proyectos', m[1]); if (!proyecto) return send(res, 404, { error: 'No existe' });
    const entidades = (await db.list('entidades')).filter(e => e.proyectoId === m[1]);
    const analisis = {}; for (const e of entidades) { const a = await db.get('analisis', e.id); if (a) analisis[e.id] = a; }
    return send(res, 200, { formato: 'calidad-web/1', proyecto, entidades, analisis }, { 'content-disposition': `attachment; filename="${slug(proyecto.nombre)}.json"` });
  }
  if (p === '/entidades' && M === 'POST') {
    const b = await body(req); if (!(await db.get('proyectos', b.proyectoId))) return send(res, 404, { error: 'Proyecto no encontrado' });
    return send(res, 200, { id: await addEntidad(b.proyectoId, b.url, b.nombre, b.rol, who) });
  }
  if ((m = p.match(/^\/entidades\/([\w.-]+)$/)) && M === 'DELETE') {
    const e = await db.get('entidades', m[1]); if (!e) return send(res, 404, { error: 'No existe' });
    await db.del('entidades', m[1]); await db.del('analisis', m[1]); await db.del('crudo', m[1]);
    const pr = await db.get('proyectos', e.proyectoId); if (pr?.objetivoId === m[1]) await db.update('proyectos', pr.id, { objetivoId: null }, who);
    return send(res, 200, { ok: true });
  }
  if ((m = p.match(/^\/entidades\/([\w.-]+)\/analizar$/)) && M === 'POST') {
    const b = await body(req); if (!(await db.get('entidades', m[1]))) return send(res, 404, { error: 'No existe' });
    const ok = app.encolar(m[1], { soloValorar: !!b.soloValorar }, who);
    return send(res, ok ? 200 : 409, ok ? { ok: true } : { error: 'Ya hay un análisis en curso para esta entidad' });
  }
  if ((m = p.match(/^\/analisis\/([\w.-]+)\/areas\/([\w]+)$/)) && M === 'PUT') {
    const b = await body(req); const a = await db.get('analisis', m[1]); if (!a) return send(res, 404, { error: 'No existe' });
    const v = a.areas.find(x => x.area === m[2]); if (!v) return send(res, 404, { error: 'Área no encontrada' });
    const n = +b.nota; if (isNaN(n) || n < 0 || n > 5 || n * 2 !== Math.round(n * 2)) return send(res, 400, { error: 'Nota no válida' });
    Object.assign(v, { nota: n, motivo: { es: String(b.motivo?.es || '').slice(0, 600), ca: String(b.motivo?.ca || '').slice(0, 600) }, revisado: true, revisadoPor: who });
    await db.set('analisis', m[1], a, who); return send(res, 200, { ok: true });
  }
  if (p === '/importar' && M === 'POST') {
    const d = await body(req, 8e6);
    if (!d.proyecto || !Array.isArray(d.entidades)) return send(res, 400, { error: 'El archivo no tiene el formato esperado' });
    const pid = await uniq('proyectos', slug(d.proyecto.id || d.proyecto.nombre)); const map = {}; const ex = new Set(await db.ids('entidades'));
    for (const e of d.entidades) {
      let id = slug(e.id || e.nombre), i = 2; const base = id; while (ex.has(id)) id = base + '-' + i++; ex.add(id); map[e.id] = id;
      const x = { ...e, proyectoId: pid }; delete x.id; delete x.jobId; if (['analizando', 'valorando'].includes(x.estado)) x.estado = 'pendiente';
      await db.set('entidades', id, x, who);
    }
    for (const [k, a] of Object.entries(d.analisis || {})) if (map[k]) await db.set('analisis', map[k], { ...a, entidadId: map[k] }, who);
    await db.set('proyectos', pid, { ...d.proyecto, id: undefined, objetivoId: map[d.proyecto.objetivoId] || null, creado: d.proyecto.creado || new Date().toISOString() }, who);
    return send(res, 200, { id: pid });
  }
  return send(res, 404, { error: 'No encontrado' });
}

const srv = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname === '/healthz') return send(res, 200, { ok: true, db: db.ready(), dbError, ia: !!process.env.ANTHROPIC_API_KEY, ...mcpEstado() });
    if (await handleMcp(req, res, url)) return;
    if (url.pathname.startsWith('/api/')) return await api(req, res, url, readSession(req));
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', ...SEC }); return res.end(INDEX); }
    if (url.pathname === '/robots.txt') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('User-agent: *\nDisallow: /\n'); }
    res.writeHead(404, { 'content-type': 'text/plain' }); res.end('No encontrado');
  } catch (e) {
    console.error(e);
    if (!res.headersSent) send(res, e.code >= 400 && e.code < 600 ? e.code : 500, { error: e.message || 'Error interno' });
  }
});

(async () => {
  if (process.env.DATABASE_URL || global.__TEST_POOL__) {
    try { await db.init(global.__TEST_POOL__); await app.limpiarInterrumpidos(); }
    catch (e) { dbError = e.message; console.error('Base de datos:', e.message); }
  } else dbError = 'falta DATABASE_URL';
  srv.listen(PORT, () => console.log('Calidad web escuchando en', PORT));
})();
module.exports = srv;
