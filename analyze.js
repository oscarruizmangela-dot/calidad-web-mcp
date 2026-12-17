'use strict';
// Motor de medición de calidad web. Mismo procedimiento y profundidad para cualquier entidad.
// No circunvala bloqueos: si robots.txt prohíbe el acceso o la web devuelve un bloqueo, se marca «no_accesible».
const { JSDOM, VirtualConsole } = require('jsdom');
const fs = require('node:fs');
const { get, getJson, UA } = require('./net');

const AXE_SRC = fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');
const MAX_LINKS = 160, MAX_SAMPLE = 14, MAX_SITEMAPS = 40, MAX_SITEMAP_URLS = 25000;
const LANGS = ['ca', 'es', 'en', 'fr', 'de', 'pt', 'it', 'eu', 'gl', 'nl'];
const TEST_RE = /(^|[-_/.])(test|testing|tests|prova|proves|prueba|pruebas|demo|ejemplo|example|sample|staging|dummy|lorem|hcaptcha|borrador|draft|copia|copy)([-_/.0-9]|$)/i;
const ENDPOINT_RE = /(update_language|switch_lang|setlang|lang=|wp-login|logout|wp-admin|cart|carrito|\/feed\/?$|xmlrpc)/i;
const SKIP_EXT = /\.(jpe?g|png|gif|webp|svg|ico|mp4|webm|mp3|zip|rar|woff2?|ttf|css|js)(\?|$)/i;

const quiet = () => { const vc = new VirtualConsole(); return vc; };
function parse(html, url) { return new JSDOM(html || '', { url, virtualConsole: quiet() }).window.document; }
const clean = s => (s || '').replace(/\s+/g, ' ').trim();
const meta = (d, sel) => d.querySelector(sel)?.getAttribute('content') || null;

// ---------- robots.txt ----------
function parseRobots(txt) {
  const groups = []; let cur = null; const sitemaps = [];
  for (const raw of (txt || '').split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim(); if (!line) continue;
    const m = line.match(/^([a-z-]+)\s*:\s*(.*)$/i); if (!m) continue;
    const k = m[1].toLowerCase(), v = m[2].trim();
    if (k === 'sitemap') { sitemaps.push(v); continue; }
    if (k === 'user-agent') { if (!cur || cur.rules.length) { cur = { agents: [], rules: [] }; groups.push(cur); } cur.agents.push(v.toLowerCase()); }
    else if ((k === 'allow' || k === 'disallow') && cur) cur.rules.push({ allow: k === 'allow', path: v });
  }
  const mine = groups.find(g => g.agents.some(a => a !== '*' && 'calidadwebbot'.includes(a))) || groups.find(g => g.agents.includes('*'));
  return { rules: mine ? mine.rules : [], sitemaps };
}
function robotsAllows(rules, pathname) {
  let best = null;
  for (const r of rules) {
    if (!r.path) continue; // «Disallow:» vacío = todo permitido
    const re = new RegExp('^' + r.path.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\\\$$/, '$'));
    if (re.test(pathname) && (!best || r.path.length > best.path.length || (r.path.length === best.path.length && r.allow))) best = r;
  }
  return !best || best.allow;
}

// ---------- utilidades de URL ----------
function langOf(u) {
  const seg = new URL(u).pathname.split('/').filter(Boolean)[0] || '';
  const s = seg.toLowerCase().split(/[-_]/)[0];
  return LANGS.includes(s) && (seg.length === 2 || /^[a-z]{2}[-_][a-z]{2}$/i.test(seg)) ? s : 'sin prefijo';
}
function firstSeg(u) {
  const segs = new URL(u).pathname.split('/').filter(Boolean);
  if (segs.length && langOf(u) !== 'sin prefijo') segs.shift();
  return segs[0] ? decodeURIComponent(segs[0]).toLowerCase() : '(raíz)';
}
const sameSite = (a, b) => { const h = x => new URL(x).hostname.replace(/^www\./, ''); try { return h(a) === h(b); } catch { return false; } };
const norm = u => { try { const x = new URL(u); x.hash = ''; return x.href; } catch { return null; } };

// ---------- sitemaps ----------
async function readSitemaps(origin, robotsSitemaps, allow, progress, sink = []) {
  const out = { fuentes: [], totalUrls: 0, porSitemap: [], urls: [], error: null };
  let queue = robotsSitemaps.length ? robotsSitemaps.slice() : [origin + '/sitemap_index.xml', origin + '/sitemap.xml', origin + '/wp-sitemap.xml'];
  const seen = new Set(); let found = false;
  while (queue.length && seen.size < MAX_SITEMAPS) {
    const sm = queue.shift(); if (seen.has(sm)) continue; seen.add(sm);
    try { if (!allow(new URL(sm).pathname)) continue; } catch { continue; }
    const r = await get(sm, { timeout: 20000, maxBytes: 8_000_000 });
    if (r.status !== 200 || !r.text || !/<(urlset|sitemapindex)/i.test(r.text)) continue;
    found = true; out.fuentes.push(sm);
    const locs = [...r.text.matchAll(/<loc>\s*(?:<!\[CDATA\[)?\s*([^<\]]+?)\s*(?:\]\]>)?\s*<\/loc>/gi)].map(m => m[1].replace(/&amp;/g, '&'));
    if (/<sitemapindex/i.test(r.text)) { queue.push(...locs); continue; }
    const lastmods = [...r.text.matchAll(/<lastmod>\s*([^<]+?)\s*<\/lastmod>/gi)].map(m => m[1]);
    const name = (new URL(sm).pathname.split('/').pop() || 'sitemap').replace(/\.xml(\.gz)?$/i, '').replace(/[-_]?sitemap\d*$/i, '').replace(/^sitemap[-_]?/i, '') || 'general';
    out.porSitemap.push({ sitemap: sm, nombre: name, urls: locs.length, ultimaFecha: lastmods.sort().pop() || null });
    for (const l of locs) { if (out.urls.length < MAX_SITEMAP_URLS) out.urls.push({ url: l, sm: name }); }
    out.totalUrls += locs.length;
    progress?.(`sitemap ${name}: ${locs.length} URLs`);
  }
  if (!found) out.error = 'No se encontró sitemap (robots.txt, /sitemap_index.xml, /sitemap.xml, /wp-sitemap.xml)';
  // Agregado por categoría (nombre del sub-sitemap o primer segmento) e idioma
  const multi = new Set(out.porSitemap.map(x => x.nombre)).size > 1; // si los sub-sitemaps no tienen nombres distintos, se agrupa por ruta
  const agg = new Map(); const pruebas = [];
  for (const { url, sm } of out.urls) {
    let cat; try { cat = multi ? sm : firstSeg(url); } catch { continue; }
    const lang = langOf(url);
    const key = cat + '|' + lang;
    if (!agg.has(key)) agg.set(key, { categoria: cat, idioma: lang, paginas: 0, ejemplos: [], pruebas: 0 });
    const a = agg.get(key); a.paginas++;
    const path = new URL(url).pathname;
    if (TEST_RE.test(path)) { a.pruebas++; if (pruebas.length < 40) pruebas.push(url); }
    if (a.ejemplos.length < 2) a.ejemplos.push(path);
  }
  out.categorias = [...agg.values()].sort((a, b) => b.paginas - a.paginas).slice(0, 60)
    .map(a => ({ ...a, limpieza: a.pruebas ? 'Revisar' : 'Mantener' }));
  out.pruebas = pruebas;
  out.idiomas = [...new Set(out.urls.map(x => { try { return langOf(x.url); } catch { return null; } }).filter(Boolean))];
  for (const x of out.urls) sink.push(x.url);
  delete out.urls; // no se devuelve la lista completa
  return out;
}

// ---------- auditoría de una página ----------
function auditDoc(d, url, origin) {
  const imgs = [...d.images];
  const canonical = d.querySelector('link[rel="canonical"]')?.getAttribute('href') || null;
  let canonAbs = null; try { canonAbs = canonical ? new URL(canonical, url).href : null; } catch {}
  const title = clean(d.title);
  const desc = meta(d, 'meta[name="description"]');
  return {
    url, title, titleLen: title.length, desc, descLen: desc ? desc.length : 0,
    h1: d.querySelectorAll('h1').length, h1Texto: clean(d.querySelector('h1')?.textContent).slice(0, 140) || null,
    canonical: canonAbs, canonicalOtroDominio: !!(canonAbs && !sameSite(canonAbs, origin)),
    canonicalPropia: !!(canonAbs && norm(canonAbs) === norm(url)),
    noindex: /noindex/i.test(meta(d, 'meta[name="robots"]') || ''),
    ogTitle: meta(d, 'meta[property="og:title"]'), ogLocale: meta(d, 'meta[property="og:locale"]'), ogUrl: meta(d, 'meta[property="og:url"]'),
    lang: d.documentElement.getAttribute('lang') || null,
    hreflang: d.querySelectorAll('link[rel="alternate"][hreflang]').length,
    imgs: imgs.length, sinAlt: imgs.filter(i => !(i.getAttribute('alt') || '').trim()).length,
    altNombreArchivo: imgs.filter(i => /\.(jpe?g|png|webp|gif|svg)$|^(img|dsc|image)[-_]?\d+/i.test((i.getAttribute('alt') || '').trim())).length,
  };
}

function extractForAI(d) {
  const body = d.body; if (!body) return {};
  const clone = body.cloneNode(true);
  clone.querySelectorAll('script,style,noscript,svg,template,iframe').forEach(n => n.remove());
  clone.querySelectorAll('*').forEach(n => n.append(' '));
  const nav = [...d.querySelectorAll('nav a, header a')].map(a => clean(a.textContent)).filter(Boolean);
  const footer = clean(d.querySelector('footer')?.textContent).slice(0, 900);
  const heads = [...d.querySelectorAll('h1,h2,h3')].slice(0, 45).map(h => h.tagName.toLowerCase() + ': ' + clean(h.textContent).slice(0, 110)).filter(x => x.length > 4);
  const ctaCount = {};
  for (const el of d.querySelectorAll('a,button')) { const t = clean(el.textContent); if (t && t.length <= 40) ctaCount[t] = (ctaCount[t] || 0) + 1; }
  const ctas = Object.entries(ctaCount).sort((a, b) => b[1] - a[1]).slice(0, 25).map(([t, n]) => ({ texto: t, veces: n }));
  const forms = [...d.querySelectorAll('form')].slice(0, 4).map(f => {
    const fields = [...f.querySelectorAll('input,select,textarea')].filter(i => !/hidden|submit|button/i.test(i.type || ''));
    return {
      campos: fields.length,
      sinEtiqueta: fields.filter(i => !(i.id && d.querySelector(`label[for="${CSS_escape(i.id)}"]`)) && !i.closest('label') && !i.getAttribute('aria-label') && !i.getAttribute('aria-labelledby')).length,
      nombres: fields.slice(0, 14).map(i => i.getAttribute('name') || i.getAttribute('placeholder') || i.type).filter(Boolean),
      consentimiento: /(privacidad|privacitat|privacy|rgpd|gdpr|acepto|accepto|consent)/i.test(f.textContent || ''),
      opciones: [...f.querySelectorAll('option')].slice(0, 25).map(o => clean(o.textContent)).filter(Boolean),
    };
  });
  const txt = clean(clone.textContent);
  const years = {}; for (const m of txt.matchAll(/\b(19[89]\d|20[0-3]\d)\b/g)) years[m[1]] = (years[m[1]] || 0) + 1;
  return {
    titulares: heads, navegacion: [...new Set(nav)].slice(0, 70), pie: footer, ctas, formularios: forms,
    telefonoVisible: !!d.querySelector('a[href^="tel:"]') || /(\+\d{2,3}[\s.]?)?\b[6789]\d{2}[\s.]?\d{2,3}[\s.]?\d{2,3}([\s.]?\d{2,3})?\b/.test(txt),
    emailVisible: /[\w.+-]+@[\w-]+\.[\w.]+/.test(txt) || !!d.querySelector('a[href^="mailto:"]'),
    copyright: (txt.match(/(©|copyright)[^.|]{0,60}/i) || [null])[0],
    anosMencionados: years,
    buscador: !!d.querySelector('input[type="search"], form[role="search"], input[name="s"], input[name="q"]'),
    bannerCookies: /(cookie|galeta)/i.test(txt) || /(cookiebot|onetrust|cookieyes|complianz|cookie-law|iubenda|usercentrics)/i.test(d.documentElement.outerHTML.slice(0, 400000)),
    texto: txt.slice(0, 5500),
  };
}
function CSS_escape(s) { return String(s).replace(/(["\\\]\[])/g, '\\$1'); }

function cms(d, headers, html) {
  const gens = [...d.querySelectorAll('meta[name="generator"]')].map(m => m.getAttribute('content') || '');
  if (/wp-content|wp-includes/.test(html)) return 'WordPress' + (gens.find(g => /wpml|polylang|elementor|divi/i.test(g)) ? ' (' + gens.find(g => /wpml|polylang|elementor|divi/i.test(g)).split(/\s/)[0] + ')' : '');
  if (gens[0]) return gens[0].slice(0, 60);
  if (/\/_next\//.test(html)) return 'Next.js';
  if (/Drupal/i.test(headers['x-generator'] || '') || /drupal-settings-json/.test(html)) return 'Drupal';
  if (/cdn\.shopify|Shopify\./.test(html)) return 'Shopify';
  if (/static\.wixstatic|wix\.com/.test(html)) return 'Wix';
  if (/hs-scripts|hubspot/i.test(html)) return 'HubSpot CMS (probable)';
  if (/liferay/i.test(html)) return 'Liferay';
  if (/webflow/i.test(html)) return 'Webflow';
  return null;
}

// ---------- accesibilidad: axe-core sobre jsdom (sin contraste de color ni layout) ----------
async function runAxe(html, url) {
  const dom = new JSDOM(html, { url, runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole: quiet() });
  const w = dom.window;
  try {
    w.eval(AXE_SRC);
    const res = await w.axe.run(w.document, {
      resultTypes: ['violations'],
      rules: { 'color-contrast': { enabled: false }, 'color-contrast-enhanced': { enabled: false } },
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice'] },
    });
    const v = res.violations.map(x => ({ id: x.id, impacto: x.impact, nodos: x.nodes.length, ayuda: x.help }));
    const sum = { critical: 0, serious: 0, moderate: 0, minor: 0 };
    for (const x of v) sum[x.impacto] = (sum[x.impacto] || 0) + x.nodos;
    return { motor: 'axe-core ' + w.axe.version + ' sobre HTML estático (sin contraste ni maquetación)', violaciones: v.sort((a, b) => b.nodos - a.nodos).slice(0, 25), nodosPorImpacto: sum, reglasIncumplidas: v.length };
  } catch (e) { return { error: 'axe-core no pudo ejecutarse: ' + e.message }; }
  finally { w.close(); }
}

// ---------- herramientas externas gratuitas ----------
async function observatory(host) {
  const r = await getJson('https://observatory-api.mdn.mozilla.net/api/v2/scan?host=' + encodeURIComponent(host), { method: 'POST', timeout: 90000 });
  if (r.status !== 200 || !r.json) return { error: r.error || ('HTTP ' + r.status), detalle: r.json?.message || r.text || null };
  const j = r.json;
  if (j.error) return { error: j.error, detalle: j.message || null };
  return { nota: j.grade, puntuacion: j.score, pruebasFallidas: j.tests_failed, pruebasSuperadas: j.tests_passed, fecha: j.scanned_at, informe: 'https://developer.mozilla.org/en-US/observatory/analyze?host=' + host };
}
async function w3c(url) {
  const r = await getJson('https://validator.w3.org/nu/?out=json&doc=' + encodeURIComponent(url), { timeout: 60000 });
  if (r.status !== 200 || !r.json) return { error: r.error || ('HTTP ' + r.status) };
  const m = r.json.messages || [];
  const errs = m.filter(x => x.type === 'error');
  const top = {}; for (const e of errs) { const k = (e.message || '').slice(0, 90); top[k] = (top[k] || 0) + 1; }
  return { errores: errs.length, avisos: m.filter(x => x.type === 'info' && x.subType === 'warning').length,
    principales: Object.entries(top).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([mensaje, veces]) => ({ mensaje, veces })) };
}
async function pagespeed(url) {
  const key = process.env.PSI_KEY;
  const q = 'https://www.googleapis.com/pagespeedonline/v5/runPagespeed?strategy=mobile&category=performance&category=accessibility&category=seo&category=best-practices&url=' + encodeURIComponent(url) + (key ? '&key=' + key : '');
  const r = await getJson(q, { timeout: 110000 });
  if (r.status !== 200 || !r.json?.lighthouseResult) return { error: r.status === 429 ? 'Cuota de PageSpeed agotada' + (key ? '' : ' (sin clave propia: añade PSI_KEY en Render)') : (r.error || ('HTTP ' + r.status)) };
  const L = r.json.lighthouseResult, a = L.audits || {}, c = L.categories || {};
  const sc = k => c[k] ? Math.round(c[k].score * 100) : null;
  return { rendimiento: sc('performance'), accesibilidad: sc('accessibility'), seo: sc('seo'), buenasPracticas: sc('best-practices'),
    lcp_s: a['largest-contentful-paint']?.numericValue ? +(a['largest-contentful-paint'].numericValue / 1000).toFixed(2) : null,
    fcp_s: a['first-contentful-paint']?.numericValue ? +(a['first-contentful-paint'].numericValue / 1000).toFixed(2) : null,
    tbt_ms: a['total-blocking-time']?.numericValue ? Math.round(a['total-blocking-time'].numericValue) : null,
    cls: a['cumulative-layout-shift']?.numericValue != null ? +a['cumulative-layout-shift'].numericValue.toFixed(3) : null,
    peso_mb: a['total-byte-weight']?.numericValue ? +(a['total-byte-weight'].numericValue / 1e6).toFixed(2) : null,
    peticiones: a['network-requests']?.details?.items?.length || null, estrategia: 'móvil' };
}

// ---------- detección de bloqueo (no se elude) ----------
function looksBlocked(r) {
  if ([401, 403, 407, 429, 451].includes(r.status)) return 'HTTP ' + r.status;
  const h = r.headers || {};
  if (h['cf-mitigated'] === 'challenge') return 'desafío anti-bots (Cloudflare)';
  if (r.status === 503 && /(just a moment|captcha|challenge|attention required)/i.test(r.text || '')) return 'desafío anti-bots';
  if (r.status >= 200 && r.status < 300 && /(<title>\s*(just a moment|attention required|access denied)|cf-chl-|captcha-delivery|px-captcha)/i.test((r.text || '').slice(0, 20000))) return 'página de desafío anti-bots';
  return null;
}

// =================================================================
async function analyze(input, progress = () => {}) {
  const started = new Date();
  const limites = [];
  let start; try { start = new URL(/^https?:\/\//i.test(input) ? input : 'https://' + input); } catch { return { estado: 'error', motivo: 'URL no válida' }; }
  const out = { version: 1, url: start.href, fecha: started.toISOString(), estado: 'analizada', limites };

  // 1) robots.txt
  progress('robots.txt');
  const origin0 = start.origin;
  const rob = await get(origin0 + '/robots.txt', { timeout: 15000, maxBytes: 500000 });
  let rules = [], robotsSitemaps = [];
  if (rob.status === 200 && rob.text && !/<html/i.test(rob.text.slice(0, 500))) { const p = parseRobots(rob.text); rules = p.rules; robotsSitemaps = p.sitemaps; }
  else if (rob.status >= 500 || rob.status === 0) {
    out.estado = 'no_accesible'; out.motivo = 'robots.txt inaccesible (' + (rob.error || 'HTTP ' + rob.status) + '): por cortesía no se rastrea'; return out;
  }
  const allow = p => robotsAllows(rules, p);
  out.robots = { encontrado: rob.status === 200, reglas: rules.length, sitemaps: robotsSitemaps.slice(0, 10) };
  if (!allow(start.pathname || '/')) { out.estado = 'no_accesible'; out.motivo = 'robots.txt no permite rastrear esta URL'; return out; }

  // 2) home
  progress('home');
  let home = await get(start.href, { timeout: 30000, maxBytes: 6_000_000 });
  if ([429, 502, 503, 504].includes(home.status)) { progress('home: servidor ocupado, reintento en 10 s'); await new Promise(r => setTimeout(r, 10000)); home = await get(start.href, { timeout: 30000, maxBytes: 6_000_000 }); }
  const blocked = looksBlocked(home);
  if (blocked) { out.estado = 'no_accesible'; out.motivo = 'La web bloquea el acceso automatizado (' + blocked + '); no se ha buscado otra vía'; return out; }
  if ([429, 502, 503, 504].includes(home.status)) { out.estado = 'error'; out.motivo = 'El servidor de la web limita la frecuencia de peticiones (HTTP ' + home.status + '); vuelve a intentarlo más tarde'; return out; }
  if (home.status !== 200 || !home.text) { out.estado = 'error'; out.motivo = 'La home no respondió correctamente (' + (home.error || 'HTTP ' + home.status) + ')'; return out; }
  const finalUrl = home.url, origin = new URL(finalUrl).origin, host = new URL(finalUrl).hostname;
  out.urlFinal = finalUrl;
  const d = parse(home.text, finalUrl);
  const vp = meta(d, 'meta[name="viewport"]');
  const resources = {
    img: d.querySelectorAll('img[src]').length, script: d.querySelectorAll('script[src]').length,
    css: d.querySelectorAll('link[rel~="stylesheet"][href]').length, iframe: d.querySelectorAll('iframe[src]').length,
  };
  const auditHome = auditDoc(d, finalUrl, origin);
  out.home = {
    status: home.status, redirecciones: home.redirects.length, ttfb_s: +(home.ms_headers / 1000).toFixed(2), html_s: +(home.ms_total / 1000).toFixed(2),
    html_kb: Math.round(home.bytes / 1024), recursosReferenciados: { ...resources, total: resources.img + resources.script + resources.css + resources.iframe },
    viewport: vp, zoomBloqueado: !!(vp && (/user-scalable\s*=\s*(no|0)/i.test(vp) || /maximum-scale\s*=\s*1(\.0)?\b/i.test(vp))),
    cms: cms(d, home.headers, home.text), ...auditHome,
  };
  out.contenido = extractForAI(d);

  // 3) en paralelo: herramientas externas (no dependen del rastreo)
  progress('Observatory, W3C, PageSpeed');
  const ext = Promise.all([observatory(host), w3c(finalUrl), pagespeed(finalUrl)]);

  // 4) seguridad propia: cabeceras y redirección http→https
  const hh = home.headers || {};
  const httpProbe = await get('http://' + host + '/', { method: 'HEAD', readBody: false, timeout: 15000 });
  out.seguridad = {
    https: finalUrl.startsWith('https:'),
    httpRedirigeAHttps: httpProbe.redirects?.[0]?.to?.startsWith('https:') || false,
    saltosHttp: httpProbe.redirects?.length || 0,
    cabeceras: {
      'strict-transport-security': !!hh['strict-transport-security'], 'content-security-policy': !!hh['content-security-policy'],
      'x-frame-options': !!hh['x-frame-options'] || /frame-ancestors/i.test(hh['content-security-policy'] || ''),
      'x-content-type-options': /nosniff/i.test(hh['x-content-type-options'] || ''), 'referrer-policy': !!hh['referrer-policy'],
      'permissions-policy': !!hh['permissions-policy'],
    },
    servidor: hh['server'] || null,
  };

  // 5) accesibilidad (axe-core estático)
  progress('accesibilidad (axe-core)');
  out.accesibilidad = await runAxe(home.text, finalUrl);
  out.accesibilidad.imgs = auditHome.imgs; out.accesibilidad.imgsSinAlt = auditHome.sinAlt;
  out.accesibilidad.zoomBloqueado = out.home.zoomBloqueado;
  out.accesibilidad.skipLink = !![...d.querySelectorAll('a[href^="#"]')].slice(0, 6).find(a => /(saltar|skip|salta|ir al contenido|anar al contingut)/i.test(a.textContent));
  out.accesibilidad.enlacesVacios = [...d.querySelectorAll('a[href]')].filter(a => !clean(a.textContent) && !a.getAttribute('aria-label') && !a.querySelector('img[alt]:not([alt=""])') && !a.getAttribute('title')).length;

  // 6) sitemaps
  progress('sitemaps');
  const smAll = [];
  out.sitemaps = await readSitemaps(origin, robotsSitemaps, allow, progress, smAll);

  // 7) muestreo de páginas interiores
  progress('muestreo de páginas');
  const homeLinks = [...d.querySelectorAll('a[href]')].map(a => a.getAttribute('href'));
  const malFormados = homeLinks.filter(h => h === '#' || /^javascript:/i.test(h || '') || /\s/.test((h || '').trim())).length;
  const internal = [...new Set(homeLinks.map(h => { try { return norm(new URL(h, finalUrl).href); } catch { return null; } })
    .filter(u => u && sameSite(u, origin) && /^https?:/.test(u) && !SKIP_EXT.test(u)))];
  const homeLang = langOf(finalUrl);
  const candidates = [...internal, ...smAll.map(norm).filter(Boolean)]
    .filter((u, i, arr) => arr.indexOf(u) === i && norm(u) !== norm(finalUrl) && !ENDPOINT_RE.test(u) && !TEST_RE.test(new URL(u).pathname))
    .filter(u => { try { return allow(new URL(u).pathname); } catch { return false; } });
  const prio = /(contact|contacte|contacto|legal|avis|aviso|privac|cookie|servic|serveis|solucion|solucions|producto|casos|case|blog|nosotros|about|empresa|qui-som|equip)/i;
  const groups = new Map();
  for (const u of candidates) { const g = firstSeg(u); if (!groups.has(g)) groups.set(g, []); groups.get(g).push(u); }
  const ordered = [...groups.entries()].sort((a, b) => (prio.test(b[0]) - prio.test(a[0])) || (b[1].some(x => internal.includes(x)) - a[1].some(x => internal.includes(x))));
  const sample = [];
  for (let round = 0; sample.length < MAX_SAMPLE && round < 3; round++) {
    for (const [, list] of ordered) {
      const pref = list.filter(u => langOf(u) === homeLang); const pick = (pref[round] || (round === 0 ? list[0] : null));
      if (pick && !sample.includes(pick)) sample.push(pick);
      if (sample.length >= MAX_SAMPLE) break;
    }
  }
  // Blog en subdominio
  const blogLink = homeLinks.map(h => { try { return new URL(h, finalUrl); } catch { return null; } })
    .find(u => u && u.hostname !== host && u.hostname.replace(/^www\./, '').endsWith(host.replace(/^www\./, '')) && /^blog\./.test(u.hostname));
  const pages = [];
  const pageDocs = [];
  await Promise.all(sample.map(async u => {
    const r = await get(u, { timeout: 20000, maxBytes: 4_000_000 });
    if (r.status === 200 && r.text) { const pd = parse(r.text, r.url); pages.push({ ...auditDoc(pd, r.url, origin), status: 200, ms: r.ms_total }); pageDocs.push({ url: r.url, d: pd }); }
    else pages.push({ url: u, status: r.status, error: r.error || null });
  }));
  out.muestreo = { paginas: pages.sort((a, b) => a.url.localeCompare(b.url)) };
  const ok = pages.filter(p => p.status === 200);
  const titles = ok.map(p => p.title);
  out.muestreo.resumen = {
    paginas: ok.length, sinDescripcion: ok.filter(p => !p.desc).length, sinH1: ok.filter(p => p.h1 === 0).length,
    variosH1: ok.filter(p => p.h1 > 1).length, sinCanonica: ok.filter(p => !p.canonical).length,
    canonicaOtroDominio: ok.filter(p => p.canonicalOtroDominio).map(p => ({ url: p.url, canonical: p.canonical })),
    noindex: ok.filter(p => p.noindex).map(p => p.url), sinOgTitle: ok.filter(p => !p.ogTitle).length,
    titulosLargos: ok.filter(p => p.titleLen > 65).length, titulosDuplicados: titles.length - new Set(titles).size,
    descripcionesLargas: ok.filter(p => p.descLen > 170).length,
    imgs: ok.reduce((a, p) => a + p.imgs, 0), sinAlt: ok.reduce((a, p) => a + p.sinAlt, 0),
    langs: [...new Set(ok.map(p => p.lang).filter(Boolean))], ogLocales: [...new Set(ok.map(p => p.ogLocale).filter(Boolean))],
  };
  // Páginas legales: texto para que la IA valore actualización y condiciones de uso
  const legal = pageDocs.find(p => /(legal|avis|aviso|condicion|terms)/i.test(p.url)) || pageDocs.find(p => /(privac|cookie)/i.test(p.url));
  if (legal) { const lb = legal.d.body?.cloneNode(true); lb?.querySelectorAll('script,style,nav,header,footer').forEach(n => n.remove()); lb?.querySelectorAll('*').forEach(n => n.append(' ')); const t = clean(lb?.textContent); out.contenido.legal = { url: legal.url, texto: t.slice(0, 1800), fechas: (t.match(/\b\d{1,2}[\/.-]\d{1,2}[\/.-](20\d{2})\b|\b(20\d{2})\b/g) || []).slice(0, 12) }; }
  out.contenido.paginasMuestreadas = ok.map(p => ({ url: p.url, title: p.title, h1: p.h1Texto }));

  // Blog
  if (blogLink) {
    progress('blog');
    const br = await get(blogLink.origin + '/', { timeout: 20000 });
    if (br.status === 200 && br.text && !looksBlocked(br)) {
      const bd = parse(br.text, br.url);
      const brob = await get(blogLink.origin + '/robots.txt', { timeout: 10000, maxBytes: 300000 });
      const bp = brob.status === 200 && brob.text ? parseRobots(brob.text) : { rules: [], sitemaps: [] };
      const bsm = await readSitemaps(blogLink.origin, bp.sitemaps, p => robotsAllows(bp.rules, p), () => {});
      out.blog = { url: br.url, ...auditDoc(bd, br.url, blogLink.origin), cms: cms(bd, br.headers, br.text), sitemap: { total: bsm.totalUrls, porSitemap: bsm.porSitemap.slice(0, 15) } };
      const posts = [...bd.querySelectorAll('time[datetime]')].map(t => t.getAttribute('datetime')).filter(Boolean).sort().reverse().slice(0, 8);
      out.blog.fechasRecientes = posts;
    } else out.blog = { url: blogLink.href, error: br.error || ('HTTP ' + br.status) };
  }

  // 8) enlaces internos rotos
  progress('enlaces internos');
  const linkSet = new Set(internal);
  for (const p of pageDocs.slice(0, 8)) for (const a of p.d.querySelectorAll('a[href]')) {
    try { const u = norm(new URL(a.getAttribute('href'), p.url).href); if (u && sameSite(u, origin) && /^https?:/.test(u)) linkSet.add(u); } catch {}
  }
  const toCheck = [...linkSet].filter(u => { try { return allow(new URL(u).pathname) && !/\.(jpe?g|png|gif|webp|svg|ico|woff2?|css|js)(\?|$)/i.test(u); } catch { return false; } }).slice(0, MAX_LINKS);
  const rotos = [], endpoints = [], noVerificados = [];
  let idx = 0;
  const pause = ms => new Promise(r => setTimeout(r, ms));
  await Promise.all(Array.from({ length: 3 }, async () => {
    while (idx < toCheck.length) {
      const u = toCheck[idx++];
      let r = await get(u, { method: 'HEAD', readBody: false, timeout: 15000 });
      if ([0, 403, 405, 501].includes(r.status)) r = await get(u, { readBody: false, timeout: 15000 });
      // 429/503: el servidor limita la frecuencia; se espera y se reintenta una vez, sin insistir más
      if ([429, 502, 503, 504].includes(r.status)) { await pause(5000); r = await get(u, { readBody: false, timeout: 20000 }); }
      if ([429, 502, 503, 504].includes(r.status)) noVerificados.push({ url: u, status: r.status });
      else if (r.status >= 400 || r.status === 0) (ENDPOINT_RE.test(u) || r.status === 400 ? endpoints : rotos).push({ url: u, status: r.status || r.error });
      await pause(150);
    }
  }));
  out.enlaces = { comprobados: toCheck.length - noVerificados.length, rotos, probablesEndpoints: endpoints, noVerificados: noVerificados.length, malFormadosEnHome: malFormados, externosComprobados: false };
  if (noVerificados.length) limites.push(noVerificados.length + ' enlaces no se pudieron verificar porque el servidor limitó la frecuencia (429/503); no se cuentan como rotos.');

  // 9) peso aproximado de la home (HEAD de recursos referenciados, parcial)
  progress('peso de recursos');
  const resUrls = [...new Set([...d.querySelectorAll('img[src],script[src],link[rel~="stylesheet"][href]')]
    .map(e => { try { return new URL(e.getAttribute('src') || e.getAttribute('href'), finalUrl).href; } catch { return null; } }).filter(u => u && /^https?:/.test(u)))].slice(0, 80);
  let sum = home.bytes, known = 0; let j = 0;
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (j < resUrls.length) { const r = await get(resUrls[j++], { method: 'HEAD', readBody: false, timeout: 10000 }); const cl = +((r.headers || {})['content-length'] || 0); if (cl) { sum += cl; known++; } }
  }));
  out.home.pesoAproximado_mb = +(sum / 1e6).toFixed(2); out.home.recursosConTamano = known; out.home.recursosComprobados = resUrls.length;

  // 10) externos
  const [obs, val, psi] = await ext;
  out.seguridad.observatory = obs; out.w3c = val; out.pagespeed = psi;

  limites.push('Una sola pasada desde un servidor (Render, EE. UU. o UE): los tiempos son de descarga del HTML, no de carga completa en navegador.');
  limites.push('Accesibilidad con axe-core sobre el HTML estático: no mide contraste de color ni elementos que se cargan con JavaScript.');
  limites.push('No se mide el desbordamiento horizontal a 375/1024 px (requiere navegador real).');
  limites.push('Solo enlaces internos (hasta ' + MAX_LINKS + '); los externos no se comprueban. No se envían formularios.');
  if (psi.error) limites.push('PageSpeed/Lighthouse: ' + psi.error + '.');
  out.duracion_s = Math.round((Date.now() - started) / 1000);
  progress('completado');
  return out;
}

module.exports = { analyze, parseRobots, robotsAllows, langOf, firstSeg, TEST_RE };
