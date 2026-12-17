'use strict';
// Peticiones de red corteses y seguras: User-Agent identificado, límite de concurrencia por host,
// redirecciones seguidas a mano y bloqueo de direcciones privadas (protección SSRF).
const dns = require('node:dns').promises;
const net = require('node:net');

const UA = 'CalidadWebBot/1.0 (+auditoria de calidad web; respeta robots.txt)';
const ALLOW_PRIVATE = process.env.ALLOW_PRIVATE === '1'; // solo para pruebas locales

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const p = ip.split('.').map(Number);
    return p[0] === 10 || p[0] === 127 || p[0] === 0 ||
      (p[0] === 169 && p[1] === 254) ||
      (p[0] === 172 && p[1] >= 16 && p[1] <= 31) ||
      (p[0] === 192 && p[1] === 168) ||
      (p[0] === 100 && p[1] >= 64 && p[1] <= 127) ||
      p[0] >= 224;
  }
  const v = ip.toLowerCase();
  if (v.startsWith('::ffff:')) return isPrivateIp(v.slice(7));
  return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80');
}

const hostOk = new Map();
async function assertPublic(urlStr) {
  const u = new URL(urlStr);
  if (!/^https?:$/.test(u.protocol)) throw new Error('Protocolo no permitido');
  if (u.username || u.password) throw new Error('URL con credenciales no permitida');
  if (u.port && !['80', '443'].includes(u.port) && !ALLOW_PRIVATE) throw new Error('Puerto no permitido');
  if (ALLOW_PRIVATE) return;
  if (hostOk.has(u.hostname)) { if (!hostOk.get(u.hostname)) throw new Error('Host no público'); return; }
  let addrs;
  try { addrs = await dns.lookup(u.hostname, { all: true }); } catch { throw new Error('DNS: no se resuelve ' + u.hostname); }
  const ok = addrs.length > 0 && addrs.every(a => !isPrivateIp(a.address));
  hostOk.set(u.hostname, ok);
  if (!ok) throw new Error('Host no público');
}

// Semáforo por host
const slots = new Map();
async function withSlot(host, fn, max = 3) {
  let s = slots.get(host);
  if (!s) { s = { n: 0, q: [] }; slots.set(host, s); }
  if (s.n >= max) await new Promise(r => s.q.push(r));
  s.n++;
  try { return await fn(); }
  finally { s.n--; const nx = s.q.shift(); if (nx) setTimeout(nx, 200); }
}

/**
 * fetch con redirecciones manuales (máx. 6), comprobando cada salto.
 * Devuelve { status, url, headers, text?, ms_headers, ms_total, bytes, redirects[] , error? }
 */
async function get(urlStr, { method = 'GET', timeout = 20000, maxBytes = 3_000_000, readBody = true, headers = {} } = {}) {
  const t0 = Date.now();
  const redirects = [];
  let cur = urlStr;
  for (let hop = 0; hop < 7; hop++) {
    try { await assertPublic(cur); } catch (e) { return { status: 0, url: cur, error: e.message, redirects }; }
    const host = new URL(cur).host;
    const res = await withSlot(host, async () => {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), timeout);
      try {
        const r = await fetch(cur, { method, redirect: 'manual', signal: ctl.signal,
          headers: { 'User-Agent': UA, 'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Accept-Language': 'es,ca;q=0.9,en;q=0.7', ...headers } });
        const ms_headers = Date.now() - t0;
        let text = null, bytes = 0;
        if (readBody && method !== 'HEAD' && r.body && !(r.status >= 300 && r.status < 400)) {
          const reader = r.body.getReader(); const chunks = [];
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            bytes += value.length; chunks.push(value);
            if (bytes > maxBytes) { try { await reader.cancel(); } catch {} break; }
          }
          text = Buffer.concat(chunks.map(c => Buffer.from(c))).toString('utf8');
        } else { try { await r.body?.cancel(); } catch {} }
        return { r, text, bytes, ms_headers };
      } catch (e) {
        return { error: e.name === 'AbortError' ? 'Tiempo de espera agotado' : (e.cause?.code || e.message) };
      } finally { clearTimeout(timer); }
    });
    if (res.error) return { status: 0, url: cur, error: res.error, redirects, ms_total: Date.now() - t0 };
    const { r } = res;
    if (r.status >= 300 && r.status < 400 && r.headers.get('location')) {
      const next = new URL(r.headers.get('location'), cur).href;
      redirects.push({ from: cur, to: next, status: r.status });
      cur = next; continue;
    }
    return { status: r.status, url: cur, headers: Object.fromEntries(r.headers), text: res.text, bytes: res.bytes,
      ms_headers: res.ms_headers, ms_total: Date.now() - t0, redirects };
  }
  return { status: 0, url: cur, error: 'Demasiadas redirecciones', redirects };
}

async function getJson(url, opts = {}) {
  // Para APIs públicas (Observatory, W3C, PageSpeed): sin semáforo de host propio más allá del general.
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), opts.timeout || 60000);
  try {
    const r = await fetch(url, { method: opts.method || 'GET', signal: ctl.signal, headers: { 'User-Agent': UA, ...(opts.headers || {}) }, body: opts.body });
    const txt = await r.text();
    let json = null; try { json = JSON.parse(txt); } catch {}
    return { status: r.status, json, text: json ? null : txt.slice(0, 300) };
  } catch (e) {
    return { status: 0, error: e.name === 'AbortError' ? 'Tiempo de espera agotado' : (e.cause?.code || e.message) };
  } finally { clearTimeout(timer); }
}

module.exports = { get, getJson, UA, isPrivateIp, assertPublic };
