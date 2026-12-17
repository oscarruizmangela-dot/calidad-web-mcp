'use strict';
// Orquestación de análisis en el servidor: medición → rúbrica → redacción con Claude (API de Anthropic).
const db = require('./db');
const { analyze } = require('./analyze');

const AREAS = [
  ['valor', 'Propuesta de valor'], ['credibilidad', 'Credibilidad y prueba social'], ['idiomas', 'Idiomas y localización'],
  ['navegacion', 'Navegación y arquitectura'], ['contenido', 'Contenido y redacción'], ['seo_onpage', 'SEO on-page'],
  ['conversion', 'Conversión'], ['blog', 'Blog y contenidos'], ['seo_tecnico', 'SEO técnico'], ['accesibilidad', 'Accesibilidad']];
const CRITS = ['C01', 'C02', 'C06', 'C03', 'C04', 'C05', 'C07', 'C08', 'C13', 'C14', 'C10', 'C11', 'C09', 'C12'];
const MODEL = process.env.AI_MODEL || 'claude-sonnet-5-5';
// Tarifas en USD (por millón de tokens y por búsqueda). Se pueden ajustar con variables de entorno si cambian.
const PRECIO = {
  entrada: +process.env.AI_PRICE_IN || 2, salida: +process.env.AI_PRICE_OUT || 10,
  cacheLectura: +process.env.AI_PRICE_CACHE_READ || 0.2, cacheEscritura: +process.env.AI_PRICE_CACHE_WRITE || 2.5,
  busqueda: (+process.env.AI_PRICE_SEARCH_1000 || 10) / 1000,
};
function costeDe(u = {}) {
  const ti = u.input_tokens || 0, to = u.output_tokens || 0, cr = u.cache_read_input_tokens || 0, cw = u.cache_creation_input_tokens || 0, bs = u.server_tool_use?.web_search_requests || 0;
  const usd = ti / 1e6 * PRECIO.entrada + to / 1e6 * PRECIO.salida + cr / 1e6 * PRECIO.cacheLectura + cw / 1e6 * PRECIO.cacheEscritura + bs * PRECIO.busqueda;
  return { tokensEntrada: ti + cr + cw, tokensSalida: to, busquedas: bs, usd: Math.round(usd * 1e6) / 1e6 };
}

const half = x => Math.max(0, Math.min(5, Math.round(x * 2) / 2));
const n1 = (x, l = 'es') => x == null || isNaN(x) ? '—' : Number(x).toLocaleString(l === 'ca' ? 'ca-ES' : 'es-ES', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const bi = (es, ca) => ({ es, ca });

// ---------------- trabajos en curso (memoria) ----------------
const jobs = new Map();          // entidadId -> mensaje de progreso
const queue = []; let running = 0; const MAX = 2;
function progreso(id, msg) { jobs.set(id, msg); }
function enCurso() { return Object.fromEntries(jobs); }

function encolar(id, opts, autor) {
  if (jobs.has(id)) return false;
  jobs.set(id, 'En cola');
  queue.push({ id, opts, autor }); pump(); return true;
}
function pump() {
  while (running < MAX && queue.length) {
    const t = queue.shift(); running++;
    ejecutar(t.id, t.opts, t.autor).catch(e => console.error('análisis', t.id, e)).finally(() => { jobs.delete(t.id); running--; pump(); });
  }
}
// Al arrancar: lo que quedó a medias por un reinicio se marca como interrumpido
async function limpiarInterrumpidos() {
  for (const e of await db.list('entidades')) if (['analizando', 'valorando'].includes(e.estado)) {
    const a = await db.get('analisis', e.id);
    await db.update('entidades', e.id, { estado: a ? 'analizada' : 'error', motivo: bi('Análisis interrumpido por un reinicio del servidor; vuelve a lanzarlo.', "Anàlisi interrompuda per un reinici del servidor; torna-la a llançar.") });
  }
}

async function ejecutar(id, { soloValorar = false } = {}, autor = null) {
  const e = await db.get('entidades', id); if (!e) return;
  const proyecto = await db.get('proyectos', e.proyectoId);
  try {
    let R;
    if (soloValorar) {
      R = (await db.get('crudo', id))?.r;
      if (!R) throw new Error('No hay medición guardada para revalorar');
    } else {
      await db.update('entidades', id, { estado: 'analizando', motivo: null }, autor);
      R = await analyze(e.url, m => progreso(id, 'Midiendo: ' + m));
      if (R.estado === 'no_accesible' || R.estado === 'error') {
        await db.update('entidades', id, { estado: R.estado, motivo: bi(R.motivo, R.motivo), fecha: R.fecha.slice(0, 10) }, autor); return;
      }
      const slim = JSON.parse(JSON.stringify(R)); if (slim.contenido) slim.contenido.texto = (slim.contenido.texto || '').slice(0, 2500);
      await db.set('crudo', id, { r: slim, fecha: R.fecha }, autor);
    }
    await db.update('entidades', id, { estado: 'valorando' }, autor);
    const isObj = proyecto?.objetivoId === id;
    const rub = rubrica(R);
    const prev = await db.get('analisis', id);
    let ai = null, aiError = null, empresaDatos = null, gastos = [];
    if (process.env.ANTHROPIC_API_KEY) {
      progreso(id, 'Esperando turno de Claude');
      await conIA(async () => {
        llamadas = [];
        try {
          progreso(id, 'Valorando con Claude (1–3 min)');
          try { ai = await valorar(e, R, rub, isObj); } catch (err) { aiError = err.message; console.error('IA', err.message); }
          if (isObj) { progreso(id, 'Buscando datos de la sociedad en la web'); try { empresaDatos = await empresa(e, R); } catch (err) { console.error('empresa', err.message); } }
        } finally { gastos = llamadas; llamadas = null; }
      });
    } else aiError = 'Sin ANTHROPIC_API_KEY: solo reglas automáticas';
    if (!ai) ai = reglas(R, isObj);
    const coste = { usd: +gastos.reduce((a, c) => a + c.usd, 0).toFixed(6), tokensEntrada: gastos.reduce((a, c) => a + c.tokensEntrada, 0), tokensSalida: gastos.reduce((a, c) => a + c.tokensSalida, 0), busquedas: gastos.reduce((a, c) => a + c.busquedas, 0), llamadas: gastos, modelo: gastos[0]?.modelo || null, tarifas: PRECIO };
    const doc = {
      entidadId: id, fecha: R.fecha.slice(0, 10), metodo: 'motor', redaccion: ai.__reglas ? 'reglas' : 'claude', aviso: aiError,
      metricas: metricas(R),
      areas: AREAS.map(([aid]) => {
        const keep = soloValorar && prev?.areas?.find(y => y.area === aid && y.revisado); if (keep) return keep;
        if (rub[aid]) return { area: aid, nota: rub[aid].nota, motivo: rub[aid].motivo, fuente: 'medicion' };
        const q = (ai.areas || []).find(y => y.area === aid);
        return { area: aid, nota: q && q.nota != null && !isNaN(+q.nota) ? half(+q.nota) : null, motivo: q?.motivo || bi('Sin valorar', 'Sense valorar'), fuente: 'criterio' };
      }),
      criterios: CRITS.map(c => { const q = (ai.criterios || []).find(y => y.id === c); return { id: c, estado: ['Cubierto', 'Parcial', 'No medido'].includes(q?.estado) ? q.estado : 'No medido', evidencia: q?.evidencia || bi('', '') }; }),
      hallazgos: (ai.hallazgos || []).slice(0, 30).map((h, i) => ({ ...h, id: (e.prefijo || 'X') + String(i + 1).padStart(2, '0'), paso: +h.paso || null, impacto: +h.impacto || null, esfuerzo: +h.esfuerzo || null })),
      sitemap: (R.sitemaps?.categorias || []).map(c => ({ categoria: c.categoria, idioma: c.idioma, paginas: c.paginas, limpieza: c.limpieza, ejemplos: c.ejemplos })),
    };
    if (isObj) {
      if (empresaDatos) Object.assign(doc, empresaDatos);
      for (const k of ['sociedad', 'hitos', 'competidores']) if (!doc[k]?.length && prev?.[k]?.length) doc[k] = prev[k];
    }
    doc.coste = coste;
    await db.set('analisis', id, doc, autor);
    // Libro de costes: se conserva aunque se borre la entidad, para que los totales sean reales
    if (gastos.length) await db.set('costes', id + '-' + Date.now(), { proyectoId: e.proyectoId, entidadId: id, nombre: e.nombre, fecha: new Date().toISOString(), autor, tipo: soloValorar ? 'revalorar' : 'analisis', usd: coste.usd, tokensEntrada: coste.tokensEntrada, tokensSalida: coste.tokensSalida, busquedas: coste.busquedas, modelo: coste.modelo }, autor);
    await db.update('entidades', id, { estado: 'analizada', fecha: doc.fecha, perfil: ai.perfil || e.perfil || null, motivo: null }, autor);
  } catch (err) {
    const prev = await db.get('analisis', id).catch(() => null);
    await db.update('entidades', id, { estado: prev ? 'analizada' : 'error', motivo: bi(err.message, err.message) }, autor).catch(() => {});
  }
}

// ---------------- métricas y rúbrica (áreas medibles) ----------------
function sinAltPct(R) { const s = R.muestreo?.resumen || {}; const tot = (s.imgs || 0) + (R.home?.imgs || 0), sin = (s.sinAlt || 0) + (R.home?.sinAlt || 0); return tot ? Math.round(sin / tot * 100) : null; }
function metricas(R) {
  const ax = R.accesibilidad?.nodosPorImpacto || {};
  return {
    metodo: 'motor', observatory: R.seguridad?.observatory?.nota ? { nota: R.seguridad.observatory.nota, puntuacion: R.seguridad.observatory.puntuacion } : null,
    a11y: R.accesibilidad?.error ? null : { herramienta: 'axe-core', graves: (ax.critical || 0) + (ax.serious || 0), reglas: R.accesibilidad?.reglasIncumplidas || 0 },
    w3c: R.w3c?.errores ?? null, sinAltPct: sinAltPct(R), rotos: (R.enlaces?.rotos || []).length, enlacesComprobados: R.enlaces?.comprobados || 0,
    tiempo_s: R.home?.html_s ?? null, tiempoTipo: 'descarga HTML desde servidor', psi: R.pagespeed?.rendimiento ?? null, psiA11y: R.pagespeed?.accesibilidad ?? null,
    lcp: R.pagespeed?.lcp_s ?? null, peso_mb: R.pagespeed?.peso_mb ?? R.home?.pesoAproximado_mb ?? null,
  };
}
function rubrica(R) {
  const out = {}; const s = R.muestreo?.resumen || {}; const h = R.home || {};
  { // Accesibilidad
    const ax = R.accesibilidad?.nodosPorImpacto || {}, g = (ax.critical || 0) + (ax.serious || 0);
    let b = g === 0 ? 4.5 : g <= 5 ? 3.5 : g <= 15 ? 2.5 : g <= 40 ? 2 : 1.5;
    const es = [`axe-core: ${g} incidencias graves o críticas en la home (${R.accesibilidad?.reglasIncumplidas || 0} reglas)`], ca = [`axe-core: ${g} incidències greus o crítiques a la home (${R.accesibilidad?.reglasIncumplidas || 0} regles)`];
    if (R.pagespeed?.accesibilidad != null) { const p = R.pagespeed.accesibilidad; b = (b + (p >= 90 ? 4.5 : p >= 80 ? 3.5 : p >= 70 ? 2.5 : 1.5)) / 2; es.push(`Lighthouse ${p}/100`); ca.push(`Lighthouse ${p}/100`); }
    if (h.zoomBloqueado) { b -= .5; es.push('zoom bloqueado'); ca.push('zoom bloquejat'); }
    const pct = sinAltPct(R); if (pct != null) { if (pct > 40) b -= .5; es.push(`${pct} % de imágenes sin alt`); ca.push(`${pct} % d'imatges sense alt`); }
    if (!R.accesibilidad?.skipLink) { es.push('sin enlace de salto'); ca.push('sense enllaç de salt'); }
    out.accesibilidad = { nota: half(Math.max(1, b)), motivo: bi(es.join('; ') + '. Sin medir contraste.', ca.join('; ') + '. Sense mesurar el contrast.') };
  }
  { // SEO técnico
    let b = 4.5; const es = [], ca = []; const pr = (R.sitemaps?.pruebas || []).length, cod = (s.canonicaOtroDominio || []).length;
    if (pr || cod) { b -= (pr && cod) ? 1.5 : 1; if (pr) { es.push(`${pr} URLs de prueba en el sitemap`); ca.push(`${pr} URLs de prova al sitemap`); } if (cod) { es.push(`${cod} canónica(s) a otro dominio`); ca.push(`${cod} canònica(es) a un altre domini`); } }
    if (R.sitemaps?.error) { b -= .5; es.push('sin sitemap'); ca.push('sense sitemap'); }
    const ro = (R.enlaces?.rotos || []).length; if (ro) b -= ro > 5 ? 1 : .5;
    es.push(`${ro} de ${R.enlaces?.comprobados || 0} enlaces internos rotos`); ca.push(`${ro} de ${R.enlaces?.comprobados || 0} enllaços interns trencats`);
    const lcp = R.pagespeed?.lcp_s;
    if (lcp != null) { if (lcp > 4) b -= .5; es.push(`LCP móvil ${n1(lcp)} s`); ca.push(`LCP mòbil ${n1(lcp, 'ca')} s`); }
    else { if ((h.html_s || 0) > 3) b -= .5; es.push(`HTML en ${n1(h.html_s)} s`); ca.push(`HTML en ${n1(h.html_s, 'ca')} s`); }
    const o = R.seguridad?.observatory;
    if (o?.nota) { if (/^[DEF]/.test(o.nota)) b -= .5; es.push(`Observatory ${o.nota}`); ca.push(`Observatory ${o.nota}`); }
    else { const c = R.seguridad?.cabeceras || {}; const f = ['strict-transport-security', 'content-security-policy', 'x-content-type-options'].filter(k => !c[k]).length; if (f >= 2) b -= .5; es.push(`${f} de 3 cabeceras clave ausentes`); ca.push(`${f} de 3 capçaleres clau absents`); }
    if ((R.w3c?.errores || 0) > 50) b -= .5;
    if (R.w3c?.errores != null) { es.push(`${R.w3c.errores} errores W3C`); ca.push(`${R.w3c.errores} errors W3C`); }
    out.seo_tecnico = { nota: half(Math.max(1, b)), motivo: bi(es.join('; ') + '.', ca.join('; ') + '.') };
  }
  { // SEO on-page
    const pages = [...(R.muestreo?.paginas || []).filter(p => p.status === 200), h]; const n = pages.length || 1;
    const r = [pages.filter(p => p.desc).length / n, pages.filter(p => p.h1 === 1).length / n, pages.filter(p => p.canonical && !p.canonicalOtroDominio).length / n,
      pages.filter(p => p.titleLen >= 10 && p.titleLen <= 65).length / n, pages.filter(p => p.ogTitle).length / n];
    let b = 1 + 4 * r.reduce((a, c) => a + c, 0) / r.length; if ((s.titulosDuplicados || 0) > 2) b -= .5;
    const pc = x => Math.round(x * 100) + ' %';
    out.seo_onpage = { nota: half(Math.max(1, b)), motivo: bi(`${n} páginas: description ${pc(r[0])}, un solo H1 ${pc(r[1])}, canónica propia ${pc(r[2])}, title de 10–65 caracteres ${pc(r[3])}, og:title ${pc(r[4])}.`, `${n} pàgines: description ${pc(r[0])}, un sol H1 ${pc(r[1])}, canònica pròpia ${pc(r[2])}, title de 10–65 caràcters ${pc(r[3])}, og:title ${pc(r[4])}.`) };
  }
  { // Idiomas
    const langs = (R.sitemaps?.idiomas || []).filter(l => l !== 'sin prefijo'); const multi = langs.length > 1 || (h.hreflang || 0) > 0;
    if (!multi) out.idiomas = { nota: 2, motivo: bi(`Un solo idioma detectado (${h.lang || 'sin atributo lang'}), sin hreflang ni versiones por idioma.`, `Un sol idioma detectat (${h.lang || 'sense atribut lang'}), sense hreflang ni versions per idioma.`) };
    else {
      let b = 4.5; const es = [`${langs.length || 'varias'} versiones (${langs.join(', ')})`], ca = [`${langs.length || 'diverses'} versions (${langs.join(', ')})`];
      if (!h.lang) { b -= .5; es.push('sin atributo lang'); ca.push('sense atribut lang'); }
      if (!(h.hreflang > 0)) { b -= .5; es.push('sin hreflang'); ca.push('sense hreflang'); }
      const loc = (h.ogLocale || '').slice(0, 2).toLowerCase(), lg = (h.lang || '').slice(0, 2).toLowerCase();
      if (loc && lg && loc !== lg) { b -= .5; es.push(`og:locale ${h.ogLocale} frente a lang ${h.lang}`); ca.push(`og:locale ${h.ogLocale} davant de lang ${h.lang}`); }
      const mis = (R.muestreo?.paginas || []).filter(p => { if (p.status !== 200 || !p.lang) return false; try { const seg = new URL(p.url).pathname.split('/')[1]; return /^[a-z]{2}$/.test(seg) && p.lang.slice(0, 2).toLowerCase() !== seg; } catch { return false; } }).length;
      if (mis) { b -= .5; es.push(`${mis} páginas con lang distinto al de su ruta`); ca.push(`${mis} pàgines amb lang diferent del de la ruta`); }
      out.idiomas = { nota: half(Math.max(1, b)), motivo: bi(es.join('; ') + '.', ca.join('; ') + '.') };
    }
  }
  return out;
}

// ---------------- reglas sin IA (respaldo) ----------------
function reglas(R, isObj) {
  const s = R.muestreo?.resumen || {}, h = R.home || {}, c = R.contenido || {};
  const H = [];
  const add = (area, severidad, plazo, paso, impacto, esfuerzo, donde, hallazgo, accion, ficha) => H.push({ area, severidad, plazo, paso, impacto, esfuerzo, donde, hallazgo, accion, ...(isObj && ficha ? ficha : {}) });
  const pr = R.sitemaps?.pruebas || [];
  if (pr.length) add('seo_tecnico', 'Alta', 'Rápida', 4, 3, 1, 'Sitemap', bi(`${pr.length} URLs de prueba en el sitemap (p. ej. ${new URL(pr[0]).pathname})`, `${pr.length} URLs de prova al sitemap (p. ex. ${new URL(pr[0]).pathname})`), bi('Retirarlas o ponerlas en noindex y regenerar el sitemap', 'Retirar-les o posar-les en noindex i regenerar el sitemap'),
    { repro: bi('Abre el sitemap y busca las URLs con test, prova o demo.', 'Obre el sitemap i cerca les URLs amb test, prova o demo.'), pasos: bi('1) Despublica o marca noindex. 2) Excluye del sitemap. 3) Regenera y pide reindexación.', '1) Despublica o marca noindex. 2) Exclou del sitemap. 3) Regenera i demana reindexació.'), verif: bi('Las URLs ya no aparecen en el sitemap.', 'Les URLs ja no apareixen al sitemap.') });
  const cod = s.canonicaOtroDominio || [];
  if (cod.length) add('seo_tecnico', 'Alta', 'Rápida', 4, 3, 1, new URL(cod[0].url).pathname, bi(`${cod.length} páginas con canónica a otro dominio (${new URL(cod[0].canonical).hostname})`, `${cod.length} pàgines amb canònica a un altre domini (${new URL(cod[0].canonical).hostname})`), bi('Corregir la canónica al dominio real', 'Corregir la canònica al domini real'),
    { repro: bi('Mira rel=canonical en el código fuente de esas páginas.', 'Mira rel=canonical al codi font d\'aquestes pàgines.'), pasos: bi('Corrige canónica y og:url en el CMS y revisa la migración.', 'Corregeix canònica i og:url al CMS i revisa la migració.'), verif: bi('La canónica apunta al dominio de producción.', 'La canònica apunta al domini de producció.') });
  if (h.zoomBloqueado) add('accesibilidad', 'Alta', 'Rápida', 3, 2, 1, 'Plantilla', bi('El viewport impide el zoom en móvil', 'El viewport impedeix el zoom al mòbil'), bi('Quitar user-scalable=no y maximum-scale=1', 'Treure user-scalable=no i maximum-scale=1'),
    { repro: bi('Revisa la etiqueta meta viewport.', 'Revisa l\'etiqueta meta viewport.'), pasos: bi('Deja width=device-width, initial-scale=1.', 'Deixa width=device-width, initial-scale=1.'), verif: bi('Se puede hacer zoom en móvil.', 'Es pot fer zoom al mòbil.') });
  const ro = R.enlaces?.rotos || [];
  if (ro.length) add('seo_tecnico', ro.length > 5 ? 'Media' : 'Baja', 'Rápida', 4, ro.length > 5 ? 2 : 1, 1, new URL(ro[0].url).pathname, bi(`${ro.length} de ${R.enlaces.comprobados} enlaces internos devuelven error`, `${ro.length} de ${R.enlaces.comprobados} enllaços interns retornen error`), bi('Corregir o redirigir los enlaces rotos', 'Corregir o redirigir els enllaços trencats'),
    { repro: bi('Visita las URLs listadas en el paso 4.', 'Visita les URLs llistades al pas 4.'), pasos: bi('Corrige el enlace o añade una redirección 301.', 'Corregeix l\'enllaç o afegeix una redirecció 301.'), verif: bi('Ninguna devuelve 4xx.', 'Cap retorna 4xx.') });
  const pct = sinAltPct(R);
  if (pct != null && pct > 20) add('accesibilidad', 'Media', 'Corto plazo', 5, 2, 2, 'Imágenes', bi(`${pct} % de imágenes sin texto alternativo`, `${pct} % d'imatges sense text alternatiu`), bi('Escribir alts descriptivos', 'Escriure alts descriptius'),
    { repro: bi('Lista las imágenes sin alt con las herramientas de desarrollo.', 'Llista les imatges sense alt amb les eines de desenvolupament.'), pasos: bi('Añade alt por idioma; las decorativas con alt vacío.', 'Afegeix alt per idioma; les decoratives amb alt buit.'), verif: bi('axe-core no da errores image-alt.', 'axe-core no dona errors image-alt.') });
  const o = R.seguridad?.observatory;
  if (o?.nota && /^[DEF]/.test(o.nota)) add('seo_tecnico', 'Media', 'Corto plazo', 5, 2, 1, 'Servidor', bi(`Cabeceras de seguridad: nota ${o.nota} en Mozilla Observatory`, `Capçaleres de seguretat: nota ${o.nota} a Mozilla Observatory`), bi('Añadir HSTS, CSP, X-Content-Type-Options y Referrer-Policy', 'Afegir HSTS, CSP, X-Content-Type-Options i Referrer-Policy'),
    { repro: bi('Analiza el dominio en Mozilla Observatory.', 'Analitza el domini a Mozilla Observatory.'), pasos: bi('Configura las cabeceras en servidor o CDN.', 'Configura les capçaleres al servidor o CDN.'), verif: bi('Observatory da B o superior.', 'Observatory dona B o superior.') });
  if ((s.sinDescripcion || 0) > 2) add('seo_onpage', 'Media', 'Rápida', 4, 2, 1, 'Varias páginas', bi(`${s.sinDescripcion} de ${s.paginas} páginas muestreadas sin meta description`, `${s.sinDescripcion} de ${s.paginas} pàgines mostrejades sense meta description`), bi('Completar las descripciones', 'Completar les descripcions'),
    { repro: bi('Revisa la meta description del código fuente.', 'Revisa la meta description del codi font.'), pasos: bi('Escribe una descripción única de 120–160 caracteres.', 'Escriu una descripció única de 120–160 caràcters.'), verif: bi('Todas las páginas tienen descripción.', 'Totes les pàgines tenen descripció.') });
  if ((R.w3c?.errores || 0) > 50) add('seo_tecnico', 'Baja', 'Corto plazo', 5, 1, 2, 'Plantillas', bi(`${R.w3c.errores} errores en el validador HTML del W3C`, `${R.w3c.errores} errors al validador HTML del W3C`), bi('Corregir el HTML de las plantillas', 'Corregir l\'HTML de les plantilles'), null);
  const sev = { Alta: 0, Media: 1, Baja: 2 }; H.sort((a, b) => sev[a.severidad] - sev[b.severidad]);
  const crit = (id, estado, es, ca) => ({ id, estado, evidencia: bi(es, ca) });
  return {
    __reglas: true, perfil: null, areas: [],
    hallazgos: H,
    criterios: [
      crit('C08', 'Parcial', `Viewport ${h.zoomBloqueado ? 'con zoom bloqueado' : 'estándar'}; desbordamiento a 375/1024 px no medido.`, `Viewport ${h.zoomBloqueado ? 'amb zoom bloquejat' : 'estàndard'}; desbordament a 375/1024 px no mesurat.`),
      crit('C10', 'Cubierto', `${(R.enlaces?.rotos || []).length} de ${R.enlaces?.comprobados || 0} enlaces internos rotos; externos no comprobados.`, `${(R.enlaces?.rotos || []).length} de ${R.enlaces?.comprobados || 0} enllaços interns trencats; externs no comprovats.`),
      crit('C11', 'Cubierto', `${s.paginas || 0} páginas: ${s.sinDescripcion || 0} sin description, ${s.sinH1 || 0} sin H1, ${(s.canonicaOtroDominio || []).length} con canónica a otro dominio.`, `${s.paginas || 0} pàgines: ${s.sinDescripcion || 0} sense description, ${s.sinH1 || 0} sense H1, ${(s.canonicaOtroDominio || []).length} amb canònica a un altre domini.`),
      crit('C09', R.pagespeed?.rendimiento != null ? 'Cubierto' : 'Parcial', R.pagespeed?.rendimiento != null ? `Lighthouse móvil ${R.pagespeed.rendimiento}/100, LCP ${R.pagespeed.lcp_s} s.` : `Descarga del HTML en ${h.html_s} s desde servidor; sin Lighthouse.`, R.pagespeed?.rendimiento != null ? `Lighthouse mòbil ${R.pagespeed.rendimiento}/100, LCP ${R.pagespeed.lcp_s} s.` : `Descàrrega de l'HTML en ${h.html_s} s des de servidor; sense Lighthouse.`),
      crit('C12', 'Cubierto', `axe-core y Observatory ${o?.nota || '—'}; ${pct ?? '—'} % de imágenes sin alt.`, `axe-core i Observatory ${o?.nota || '—'}; ${pct ?? '—'} % d'imatges sense alt.`),
      crit('C14', 'Parcial', `${(c.formularios || []).length} formularios en la home; envío no probado.`, `${(c.formularios || []).length} formularis a la home; enviament no provat.`),
    ],
  };
}

// ---------------- registro de costes ----------------
let llamadas = null; // llamadas a la API del análisis en curso (los análisis con IA se ejecutan de uno en uno, ver colaIA)
function registrarLlamada(tipo, c) { if (llamadas && c) llamadas.push({ tipo, ...c }); }
let colaIA = Promise.resolve();
function conIA(fn) { const p = colaIA.then(fn, fn); colaIA = p.catch(() => {}); return p; }

// ---------------- Claude (API de Anthropic) ----------------
function parseJson(text) {
  const t = (text || '').trim();
  try { return JSON.parse(t); } catch {}
  const f = t.match(/```(?:json)?\s*([\s\S]*?)```/); if (f) { try { return JSON.parse(f[1]); } catch {} }
  const a = t.indexOf('{'), b = t.lastIndexOf('}'); if (a >= 0 && b > a) { try { return JSON.parse(t.slice(a, b + 1)); } catch {} }
  throw new Error('La respuesta de Claude no es JSON válido');
}
async function claude(prompt, { maxTokens = 12000, webSearch = false } = {}) {
  const body = { model: MODEL, max_tokens: maxTokens, messages: [{ role: 'user', content: prompt }] };
  if (webSearch) body.tools = [{ type: 'web_search_20250305', name: 'web_search', max_uses: 5 }];
  const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 300000);
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', signal: ctl.signal,
      headers: { 'content-type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { const err = new Error('API de Anthropic: ' + (j.error?.message || 'HTTP ' + r.status)); err.status = r.status; throw err; }
    const text = (j.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n');
    const sources = (j.content || []).filter(b => b.type === 'web_search_tool_result').flatMap(b => (Array.isArray(b.content) ? b.content : []).map(x => x.url)).filter(Boolean);
    return { text, sources, stop: j.stop_reason, coste: { ...costeDe(j.usage), modelo: j.model || MODEL } };
  } finally { clearTimeout(timer); }
}
function compact(R) {
  const r = JSON.parse(JSON.stringify(R)); delete r.version;
  if (r.muestreo) r.muestreo.paginas = r.muestreo.paginas.map(p => ({ url: p.url, status: p.status, title: p.title, desc: p.desc ? p.desc.slice(0, 160) : null, h1: p.h1, h1Texto: p.h1Texto, canonical: p.canonical, noindex: p.noindex, lang: p.lang, ogLocale: p.ogLocale, imgs: p.imgs, sinAlt: p.sinAlt }));
  if (r.contenido) r.contenido.texto = (r.contenido.texto || '').slice(0, 4500);
  return r;
}
async function valorar(e, R, rub, isObj) {
  const qual = AREAS.filter(([a]) => !rub[a]).map(([a, n]) => a + ' (' + n + ')').join(', ');
  const prompt = `Eres un analista de calidad web. Valora la web «${e.nombre}» (${R.urlFinal || e.url}) con los datos medidos por un motor automático (JSON al final). Rol en el proyecto: ${isObj ? 'ENTIDAD OBJETIVO' : 'REFERENCIA de benchmark'}. Aplica exactamente la misma exigencia sea objetivo o referencia: no favorezcas a ninguna.

Reglas:
- Usa solo hechos que aparezcan en los datos. Cada nota, evidencia y hallazgo cita una cifra o un hecho observable concreto. No inventes cifras.
- Escala de notas (0–5, pasos de 0,5): 5 ejemplar; 4 sólido con detalles menores; 3 correcto con deuda puntual; 2 deficiente con problemas medidos; 1 grave; 0 inexistente.
- Puntúa SOLO estas áreas cualitativas: ${qual}. Las áreas medidas ya tienen nota por rúbrica: ${JSON.stringify(Object.fromEntries(Object.entries(rub).map(([k, v]) => [k, v.nota])))}.
- Evalúa los 14 criterios (${CRITS.join(', ')}) con estado "Cubierto" (comprobado a fondo con los datos), "Parcial" o "No medido". Guía: C01 Autoridad (titular, CIF, certificaciones, premios); C02 Audiencia (¿declara a quién se dirige?); C06 Condiciones de uso (aviso legal, derechos, licencia); C03 Actualización (fechas en legal, años, copyright, contenido antiguo); C04 Objetividad (publicidad, cifras sin fuente); C05 Contenido (erratas, anglicismos, restos de plantilla); C07 Usabilidad (menú, duplicados, buscador); C08 Diseño adaptable (solo se mide el viewport: como mucho "Parcial"); C13 Claridad y CTA; C14 Formularios y botones (el envío nunca se prueba: como mucho "Parcial"); C10 Enlaces; C11 SEO básico; C09 Velocidad (umbral 3 s; tiempos de descarga del HTML desde servidor y, si existe, Lighthouse móvil); C12 Accesibilidad y seguridad.
- Hallazgos: entre 4 y 12, los más relevantes, de mayor a menor severidad. Campos: area (uno de: ${AREAS.map(a => a[0]).join(', ')}), severidad ("Alta"|"Media"|"Baja"), plazo ("Rápida"|"Corto plazo"|"Estratégico"), paso (1 quién está detrás, 2 qué cuenta, 3 cómo se recorre, 4 cómo se encuentra/SEO/sitemaps/enlaces, 5 solidez: velocidad, accesibilidad, seguridad), impacto 1–3, esfuerzo 1–3, donde, hallazgo y accion${isObj ? ', y además repro (cómo reproducirlo), pasos (cómo corregirlo, numerado) y verif (cómo comprobar que está arreglado)' : ''}.
- Todos los textos en castellano (es) y catalán (ca), en frases cortas.

Responde SOLO con un JSON con esta forma:
{"perfil":{"es":"una o dos frases","ca":"..."},
 "areas":[{"area":"valor","nota":3.5,"motivo":{"es":"...","ca":"..."}}],
 "criterios":[{"id":"C01","estado":"Parcial","evidencia":{"es":"...","ca":"..."}}],
 "hallazgos":[{"area":"seo_tecnico","severidad":"Alta","plazo":"Rápida","paso":4,"impacto":3,"esfuerzo":1,"donde":"/ruta/","hallazgo":{"es":"...","ca":"..."},"accion":{"es":"...","ca":"..."}${isObj ? ',"repro":{"es":"...","ca":"..."},"pasos":{"es":"...","ca":"..."},"verif":{"es":"...","ca":"..."}' : ''}}]}

Datos medidos (JSON):
${JSON.stringify(compact(R))}`;
  // La respuesta es larga (bilingüe y, en el objetivo, con pasos de reproducción): margen amplio
  // y un segundo intento más compacto si llega cortada o no es JSON válido.
  let out = null, ultimoError = null;
  for (const intento of [0, 1]) {
    const extra = intento ? '\n\nIMPORTANTE: tu respuesta anterior llegó cortada o no era JSON válido. Sé más breve: como máximo 8 hallazgos y frases de menos de 20 palabras. Responde SOLO con el JSON, sin texto antes ni después.' : '';
    const res = await claude(prompt + extra, { maxTokens: 24000 });
    registrarLlamada('valoracion', res.coste);
    try {
      if (res.stop === 'max_tokens') throw new Error('La respuesta de Claude llegó cortada (límite de longitud)');
      out = parseJson(res.text);
      if (!Array.isArray(out.criterios)) throw new Error('Valoración incompleta');
      break;
    } catch (err) { ultimoError = err; out = null; console.error('IA intento', intento + 1, err.message); }
  }
  if (!out) throw ultimoError;
  return out;
}
async function empresa(e, R) {
  const prompt = `Busca en la web información pública y gratuita sobre la entidad titular de la web ${R.urlFinal || e.url} («${e.nombre}»). Pie de su web: ${JSON.stringify((R.contenido?.pie || '').slice(0, 500))}. Texto legal: ${JSON.stringify((R.contenido?.legal?.texto || '').slice(0, 900))}.
Usa preferentemente registros mercantiles gratuitos (InfoNIF, BORME, Infoempresa) y la propia web. Si un dato no es público gratis, dilo; empleados y facturación de terceros se marcan como estimación. No inventes nada: si no lo encuentras, omítelo.
Responde SOLO con JSON:
{"sociedad":[{"campo":{"es":"Razón social","ca":"Raó social"},"valor":{"es":"...","ca":"..."},"fuente":"URL o nombre de la fuente"}],
 "hitos":[{"fecha":"AAAA-MM-DD","titulo":{"es":"...","ca":"..."}}],
 "competidores":[{"empresa":"...","tipo":{"es":"...","ca":"..."},"solape":"Alto|Medio|Bajo","oferta":{"es":"...","ca":"..."},"fuente":"URL o «conocimiento general, no verificado»"}]}
Campos de sociedad, si existen: razón social, CIF/NIF, constitución, capital social, domicilio social, registro mercantil, administrador, objeto social, empleados (estimación), facturación (estimación). Hasta 12 hitos y 6 competidores.`;
  let res;
  try { res = await claude(prompt, { maxTokens: 6000, webSearch: true }); }
  catch (err) { if (err.status === 400) res = await claude(prompt + '\n(Sin búsqueda web disponible: responde solo con lo que sepas con seguridad y marca la fuente como «conocimiento general, no verificado».)', { maxTokens: 6000 }); else throw err; }
  registrarLlamada('empresa', res.coste);
  let out;
  try { out = parseJson(res.text); }
  catch (err) {
    console.error('empresa: respuesta no JSON, reintento', err.message);
    const r2 = await claude(prompt + '\n\nIMPORTANTE: responde SOLO con el JSON pedido, sin texto antes ni después.', { maxTokens: 6000 });
    registrarLlamada('empresa', r2.coste); out = parseJson(r2.text); res.sources = [...(res.sources || []), ...(r2.sources || [])];
  }
  return { sociedad: (out.sociedad || []).slice(0, 14), hitos: (out.hitos || []).slice(0, 14), competidores: (out.competidores || []).slice(0, 8), fuentesWeb: [...new Set(res.sources)].slice(0, 10) };
}

// Datos crudos reducidos para la interfaz
function crudoUI(c) {
  const r = c?.r; if (!r) return null;
  return { urlFinal: r.urlFinal || r.url || null,
    contenido: r.contenido && { ctas: r.contenido.ctas, formularios: r.contenido.formularios, telefonoVisible: r.contenido.telefonoVisible, buscador: r.contenido.buscador },
    muestreo: r.muestreo && { resumen: r.muestreo.resumen, paginas: (r.muestreo.paginas || []).slice(0, 30).map(x => ({ url: x.url, status: x.status, title: x.title, h1: x.h1, desc: !!x.desc, noindex: !!x.noindex, lang: x.lang })) }, enlaces: r.enlaces && { comprobados: r.enlaces.comprobados, rotos: (r.enlaces.rotos || []).slice(0, 20), noVerificados: r.enlaces.noVerificados },
    seguridad: r.seguridad && { cabeceras: r.seguridad.cabeceras, httpRedirigeAHttps: r.seguridad.httpRedirigeAHttps }, home: r.home && { zoomBloqueado: r.home.zoomBloqueado, cms: r.home.cms },
    blog: r.blog && { url: r.blog.url, title: r.blog.title, h1: r.blog.h1, desc: r.blog.desc, sitemap: r.blog.sitemap && { total: r.blog.sitemap.total }, fechasRecientes: r.blog.fechasRecientes }, limites: r.limites };
}

module.exports = { PRECIO, costeDe, encolar, enCurso, limpiarInterrumpidos, crudoUI, rubrica, reglas, metricas, _ejecutar: ejecutar };
