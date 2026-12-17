# Calidad web · benchmark

Herramienta web para analizar la calidad de una web (entidad objetivo) y compararla con webs de referencia. Interfaz en castellano y catalán.

- **Interfaz**: itinerario de 7 pasos, benchmark con radar, matriz impacto/esfuerzo, plan de acción, ficha de cada hallazgo con «Copiar incidencia», edición de notas, exportar/importar proyectos en JSON.
- **Motor de medición** (gratuito): robots.txt (se respeta), sitemaps, muestreo de ~14 páginas, hasta 160 enlaces internos, cabeceras de seguridad, Mozilla Observatory, validador W3C, axe-core y PageSpeed (con `PSI_KEY`). No elude bloqueos ni envía formularios.
- **Redacción con Claude** (API de Anthropic): notas de las áreas cualitativas, 14 criterios, hallazgos con ficha y datos de la sociedad con búsqueda web. Sin clave, se usan reglas automáticas.
- **Conector MCP** para Claude en `/mcp/<MCP_TOKEN>` (herramientas `iniciar_analisis` y `estado_analisis`).

## Variables de entorno (Render → Environment)
| Variable | Obligatoria | Qué es |
|---|---|---|
| `DATABASE_URL` | sí | Cadena de conexión de Postgres (Neon o Supabase, gratis). |
| `APP_PASSWORD` | sí | Contraseña del equipo para entrar en la web. |
| `ANTHROPIC_API_KEY` | recomendada | Clave de la API de Anthropic para la redacción con Claude. |
| `MCP_TOKEN` | sí | Secreto de la URL del conector MCP (≥16 caracteres). |
| `AI_MODEL` | no | Modelo (por defecto `claude-sonnet-5-5`). |
| `PSI_KEY` | no | Clave gratuita de PageSpeed Insights para Lighthouse. |
| `SESSION_SECRET` | no | Secreto de las cookies de sesión (si no, se deriva de los anteriores). |

## Despliegue
Servicio web Node en Render: build `npm ci`, start `npm start`, health check `/healthz`. Todos los archivos están en la raíz.

## Límites
Una sola pasada por análisis desde un servidor: tiempos de descarga del HTML (no carga completa en navegador), axe-core sin contraste de color, sin medir desbordamiento a 375/1024 px, solo enlaces internos. Las notas de las áreas cualitativas son criterio de Claude sobre datos medidos; las de medición salen de una rúbrica fija.
