'use strict';
// Servidor MCP (HTTP «streamable», sin estado) que expone el motor de medición como conector de Claude.
// Ruta: /mcp/<MCP_TOKEN>. El token en la ruta evita que cualquiera use el servidor para rastrear webs.
const http = require('node:http');
const crypto = require('node:crypto');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { z } = require('zod');
const { analyze } = require('./analyze');

const PORT = +process.env.PORT || 10000;
const TOKEN = process.env.MCP_TOKEN || '';
if (!TOKEN || TOKEN.length < 16) console.warn('AVISO: define MCP_TOKEN (≥16 caracteres) para proteger el servidor.');

// ---- cola de trabajos en memoria ----
const jobs = new Map();           // id -> {id,url,estado,progreso[],inicio,fin,resultado,error}
const recent = new Map();         // url -> id (reutiliza un análisis de los últimos 10 min)
const MAX_PAR = 2; let running = 0; const queue = [];

function pump() {
  while (running < MAX_PAR && queue.length) {
    const job = queue.shift(); running++;
    job.estado = 'analizando'; job.inicio = new Date().toISOString();
    analyze(job.url, m => { job.progreso.push(m); if (job.progreso.length > 40) job.progreso.shift(); })
      .then(r => { job.resultado = r; job.estado = 'completado'; })
      .catch(e => { job.error = String(e && e.message || e); job.estado = 'error'; })
      .finally(() => { job.fin = new Date().toISOString(); running--; pump(); });
  }
}
setInterval(() => { // limpieza: trabajos de más de 2 h
  const lim = Date.now() - 2 * 3600e3;
  for (const [id, j] of jobs) if (j.creado < lim) jobs.delete(id);
  for (const [u, id] of recent) if (!jobs.has(id)) recent.delete(u);
}, 600e3).unref();

function normalize(u) {
  const x = new URL(/^https?:\/\//i.test(u) ? u.trim() : 'https://' + u.trim());
  x.hash = ''; return x.href;
}
function startJob(url, forzar) {
  const key = normalize(url);
  const prev = recent.get(key) && jobs.get(recent.get(key));
  if (!forzar && prev && (prev.estado !== 'completado' || Date.now() - prev.creado < 600e3) && prev.estado !== 'error') return prev;
  if (jobs.size > 200) throw new Error('Demasiados trabajos en memoria; inténtalo en unos minutos');
  const job = { id: crypto.randomUUID(), url: key, estado: 'en_cola', progreso: [], creado: Date.now() };
  jobs.set(job.id, job); recent.set(key, job.id); queue.push(job); pump();
  return job;
}
const view = (j, conResultado) => ({
  job_id: j.id, url: j.url, estado: j.estado, progreso: j.progreso.slice(-6), inicio: j.inicio || null, fin: j.fin || null,
  posicionEnCola: j.estado === 'en_cola' ? queue.indexOf(j) + 1 : 0,
  ...(j.error ? { error: j.error } : {}), ...(conResultado && j.resultado ? { resultado: j.resultado } : {}),
});
const text = o => ({ content: [{ type: 'text', text: JSON.stringify(o) }] });

function buildServer() {
  const s = new McpServer({ name: 'calidad-web', version: '1.0.0' }, {
    instructions: 'Motor gratuito de medición de calidad web. Llama a iniciar_analisis con una URL y después a estado_analisis cada 10-15 s hasta estado "completado". Respeta robots.txt y no elude bloqueos: una web bloqueada vuelve con estado "no_accesible".',
  });
  s.registerTool('iniciar_analisis', {
    title: 'Iniciar análisis de calidad web',
    description: 'Lanza la medición de una web (robots, sitemaps, muestreo de ~14 páginas, enlaces internos, cabeceras, Observatory, W3C, axe-core, PageSpeed). Devuelve job_id. Tarda de 1 a 4 minutos; consulta con estado_analisis.',
    inputSchema: { url: z.string().min(3).max(500).describe('URL de la home, p. ej. https://www.ejemplo.com'), forzar: z.boolean().optional().describe('Repetir aunque haya un análisis de los últimos 10 minutos') },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async ({ url, forzar }) => {
    try { return text(view(startJob(url, !!forzar), false)); }
    catch (e) { return { isError: true, content: [{ type: 'text', text: 'No se pudo iniciar: ' + e.message }] }; }
  });
  s.registerTool('estado_analisis', {
    title: 'Estado y resultado de un análisis',
    description: 'Devuelve el estado de un análisis (en_cola, analizando, completado, error) y, cuando termina, el resultado completo en JSON.',
    inputSchema: { job_id: z.string().uuid() },
    annotations: { readOnlyHint: true },
  }, async ({ job_id }) => {
    const j = jobs.get(job_id);
    if (!j) return { isError: true, content: [{ type: 'text', text: 'Trabajo no encontrado (el servidor puede haberse reiniciado): vuelve a iniciar el análisis.' }] };
    return text(view(j, true));
  });
  return s;
}

const srv = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/healthz' || url.pathname === '/') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, servicio: 'calidad-web-mcp', trabajos: jobs.size, enCurso: running }));
  }
  const m = url.pathname.match(/^\/mcp\/([^/]+)\/?$/);
  const tokOk = m && TOKEN && m[1].length === TOKEN.length && crypto.timingSafeEqual(Buffer.from(m[1]), Buffer.from(TOKEN));
  if (!tokOk) { res.writeHead(404); return res.end('Not found'); }
  if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); return res.end(); }
  let body = '';
  for await (const c of req) { body += c; if (body.length > 1e6) { res.writeHead(413); return res.end(); } }
  let parsed; try { parsed = JSON.parse(body); } catch { res.writeHead(400); return res.end('JSON no válido'); }
  const server = buildServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => { transport.close(); server.close(); });
  try { await server.connect(transport); await transport.handleRequest(req, res, parsed); }
  catch (e) { if (!res.headersSent) { res.writeHead(500); res.end('Error interno'); } console.error(e); }
});
srv.listen(PORT, () => console.log('calidad-web-mcp escuchando en', PORT));
