# calidad-web-mcp

Motor de medición de calidad web, gratuito, expuesto como **servidor MCP** para usarlo como conector personalizado de Claude y desde la herramienta web «Calidad web · benchmark».

## Qué mide (mismo procedimiento para cualquier web)
- `robots.txt` (se respeta; si prohíbe el acceso → `no_accesible`) y detección de bloqueos (403/429/desafíos anti-bots: no se eluden).
- Home: estado, TTFB, descarga del HTML, recursos referenciados, peso aproximado, viewport/zoom, CMS, metadatos.
- Sitemaps (índice → sub-sitemaps), agregados por categoría e idioma, con detección de páginas de prueba.
- Muestreo de hasta 14 páginas interiores: title, description, H1, canónica (y si apunta a otro dominio), noindex, og:*, lang, imágenes sin alt.
- Enlaces internos (hasta 160) y enlaces mal formados.
- Cabeceras de seguridad propias + Mozilla HTTP Observatory.
- Validador HTML Nu del W3C.
- Accesibilidad con axe-core sobre el HTML estático (sin contraste de color).
- PageSpeed/Lighthouse (móvil) si hay cuota; con `PSI_KEY` propia (gratis) es fiable.
- Extractos de contenido (titulares, navegación, CTAs, formularios, pie, texto legal) para la valoración cualitativa.

## Herramientas MCP
- `iniciar_analisis({url, forzar?})` → `job_id`
- `estado_analisis({job_id})` → estado y, al terminar, `resultado`

## Despliegue en Render (capa gratuita)
Servicio web Node: build `npm install`, start `npm start` (archivos en la raíz: `server.js`, `analyze.js`, `net.js`). Variables:
- `MCP_TOKEN` (obligatoria, ≥16 caracteres): la URL del conector es `https://<servicio>.onrender.com/mcp/<MCP_TOKEN>`.
- `PSI_KEY` (opcional): clave gratuita de la API de PageSpeed Insights.

El servicio gratuito se duerme tras 15 min sin uso; la primera llamada tarda ~1 min en despertarlo.

## Límites
Una sola pasada desde un servidor; tiempos de descarga del HTML (no carga completa en navegador); sin desbordamiento 375/1024 px; solo enlaces internos; no se envían formularios.
