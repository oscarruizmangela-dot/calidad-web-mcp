'use strict';
// Almacén de documentos JSON sobre Postgres (Neon, Supabase o cualquier Postgres).
// Una sola tabla: docs(col, id, data jsonb, actualizado, autor).
let pool = null;

async function init(customPool) {
  if (customPool) pool = customPool;
  else {
    const { Pool } = require('pg');
    const cs = process.env.DATABASE_URL;
    if (!cs) throw new Error('Falta DATABASE_URL');
    pool = new Pool({ connectionString: cs, ssl: /localhost|127\.0\.0\.1/.test(cs) ? false : { rejectUnauthorized: false }, max: 4 });
  }
  await pool.query(`CREATE TABLE IF NOT EXISTS docs (
    col TEXT NOT NULL, id TEXT NOT NULL, data JSONB NOT NULL,
    actualizado TIMESTAMPTZ NOT NULL DEFAULT now(), autor TEXT,
    PRIMARY KEY (col, id))`);
}
const ready = () => !!pool;

async function get(col, id) {
  const r = await pool.query('SELECT data FROM docs WHERE col=$1 AND id=$2', [col, id]);
  return r.rows[0] ? { ...r.rows[0].data, id } : null;
}
async function list(col) {
  const r = await pool.query('SELECT id, data FROM docs WHERE col=$1', [col]);
  return r.rows.map(x => ({ ...x.data, id: x.id }));
}
async function set(col, id, data, autor = null) {
  const d = { ...data }; delete d.id;
  await pool.query(`INSERT INTO docs (col, id, data, actualizado, autor) VALUES ($1,$2,$3,now(),$4)
    ON CONFLICT (col, id) DO UPDATE SET data=EXCLUDED.data, actualizado=now(), autor=EXCLUDED.autor`, [col, id, JSON.stringify(d), autor]);
}
async function update(col, id, patch, autor = null) {
  const cur = await get(col, id);
  if (!cur) throw new Error('No existe ' + col + '/' + id);
  await set(col, id, { ...cur, ...patch }, autor);
}
async function del(col, id) { await pool.query('DELETE FROM docs WHERE col=$1 AND id=$2', [col, id]); }
async function ids(col) { return (await pool.query('SELECT id FROM docs WHERE col=$1', [col])).rows.map(r => r.id); }

module.exports = { init, ready, get, list, set, update, del, ids };
