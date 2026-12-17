const { createClient } = require('@libsql/client');

const JSON_FIELDS = ['tecnicas', 'destinatarios', 'ocasiones', 'fotos', 'badges'];

const KNOWN_COLUMNS = new Set([
  'id', 'codigo', 'nombre', 'categoria', 'rango', 'minimo', 'material',
  'medidas', 'colores', 'descripcion', 'tecnicas', 'destinatarios', 'ocasiones',
  'proveedor', 'notas', 'drive_code', 'subcategoria', 'estado', 'fecha_carga',
  'emoji', 'badge', 'badges', 'fotos', 'precio_proveedor', 'marca_id', 'created_at',
  'codigo_proveedor', 'nombre_proveedor', 'referencia_proveedor',
]);

let client;

const PROVEEDOR_PROMOCION_UMBRAL = 3;

function normalizeProveedor(s) {
  // Descompone a NFD y descarta los diacríticos combinantes (U+0300 a U+036F)
  const desc = (s || '').trim().toLowerCase().normalize('NFD');
  let out = '';
  for (const ch of desc) {
    const cp = ch.codePointAt(0);
    if (cp >= 0x0300 && cp <= 0x036f) continue;
    out += ch;
  }
  return out;
}

function parseRow(obj) {
  if (!obj) return null;
  const out = { ...obj };
  for (const f of JSON_FIELDS) {
    try { out[f] = JSON.parse(out[f] || '[]'); } catch { out[f] = []; }
  }
  return out;
}

function serializeRow(data) {
  const out = {};
  for (const [k, v] of Object.entries(data)) {
    if (KNOWN_COLUMNS.has(k)) out[k] = v;
  }
  for (const f of JSON_FIELDS) {
    if (Array.isArray(out[f])) out[f] = JSON.stringify(out[f]);
  }
  return out;
}

async function query(sql, args = []) {
  const result = await client.execute({ sql, args });
  return result.rows.map(row => parseRow({ ...row }));
}

async function queryOne(sql, args = []) {
  const rows = await query(sql, args);
  return rows[0] || null;
}

async function initDb() {
  const isProduction = process.env.NODE_ENV === 'production' || process.env.TURSO_URL;
  client = createClient(
    isProduction
      ? { url: process.env.TURSO_URL, authToken: process.env.TURSO_TOKEN }
      : { url: 'file:../promoplanet.db' }
  );

  await client.execute(`
    CREATE TABLE IF NOT EXISTS marcas (
      id       INTEGER PRIMARY KEY AUTOINCREMENT,
      nombre   TEXT NOT NULL UNIQUE,
      logo_url TEXT DEFAULT ''
    )
  `);

  await client.execute(`
    CREATE TABLE IF NOT EXISTS productos (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      codigo        TEXT NOT NULL UNIQUE,
      nombre        TEXT NOT NULL,
      categoria     TEXT NOT NULL,
      rango         TEXT NOT NULL DEFAULT 'intermedio',
      minimo        INTEGER NOT NULL DEFAULT 50,
      material      TEXT DEFAULT '',
      medidas       TEXT DEFAULT '',
      colores       TEXT DEFAULT '',
      descripcion   TEXT DEFAULT '',
      tecnicas      TEXT DEFAULT '[]',
      destinatarios TEXT DEFAULT '[]',
      ocasiones     TEXT DEFAULT '[]',
      proveedor     TEXT DEFAULT '',
      notas         TEXT DEFAULT '',
      drive_code    TEXT DEFAULT '',
      subcategoria  TEXT DEFAULT '',
      estado        TEXT NOT NULL DEFAULT 'borrador',
      fecha_carga   TEXT NOT NULL,
      emoji            TEXT DEFAULT '📦',
      badge            TEXT DEFAULT '',
      fotos            TEXT DEFAULT '[]',
      precio_proveedor REAL DEFAULT NULL
    )
  `);

  for (const col of [
    "ALTER TABLE productos ADD COLUMN subcategoria TEXT DEFAULT ''",
    "ALTER TABLE productos ADD COLUMN badges TEXT DEFAULT '[]'",
    "ALTER TABLE productos ADD COLUMN precio_proveedor REAL DEFAULT NULL",
    "ALTER TABLE productos ADD COLUMN marca_id INTEGER DEFAULT NULL",
    "ALTER TABLE productos ADD COLUMN created_at TEXT DEFAULT '2020-01-01'",
    "ALTER TABLE productos ADD COLUMN codigo_proveedor TEXT DEFAULT ''",
    "ALTER TABLE productos ADD COLUMN nombre_proveedor TEXT DEFAULT ''",
    "ALTER TABLE productos ADD COLUMN referencia_proveedor TEXT DEFAULT ''",
    "ALTER TABLE productos ADD COLUMN updated_at TEXT DEFAULT NULL",
  ]) {
    try { await client.execute(col); } catch {}
  }

  // El código y el nombre del proveedor se unificaron en una sola casilla (referencia_proveedor).
  // Pasa lo que había en las dos columnas viejas y después las vacía, así no se vuelve a copiar.
  try {
    await client.execute(`
      UPDATE productos SET referencia_proveedor = TRIM(
        COALESCE(nombre_proveedor, '') ||
        CASE WHEN COALESCE(nombre_proveedor, '') != '' AND COALESCE(codigo_proveedor, '') != '' THEN ' · ' ELSE '' END ||
        COALESCE(codigo_proveedor, '')
      )
      WHERE COALESCE(referencia_proveedor, '') = ''
        AND (COALESCE(nombre_proveedor, '') != '' OR COALESCE(codigo_proveedor, '') != '')
    `);
    await client.execute("UPDATE productos SET nombre_proveedor = '', codigo_proveedor = '' WHERE COALESCE(nombre_proveedor, '') != '' OR COALESCE(codigo_proveedor, '') != ''");
  } catch (err) {
    console.error('Migración referencia_proveedor:', err.message);
  }

  const migracionCats = [
    ['kits',      'onboarding'],
    ['papeleria', 'escritorio'],
    ['bolsos',    'bolsos_mochilas'],
    ['cotidiano', 'escritorio'],
    ['premium',   'reconocimiento'],
  ];
  for (const [viejo, nuevo] of migracionCats) {
    await client.execute({ sql: 'UPDATE productos SET categoria = ? WHERE categoria = ?', args: [nuevo, viejo] });
  }

  await client.execute(`
    CREATE TABLE IF NOT EXISTS clientes (
      id                  INTEGER PRIMARY KEY AUTOINCREMENT,
      razon_social        TEXT NOT NULL,
      contacto            TEXT,
      cargo               TEXT,
      email               TEXT,
      telefono            TEXT,
      condicion_pago      TEXT DEFAULT '30 días corridos desde la fecha de factura',
      plazo_entrega       TEXT DEFAULT '15 días hábiles',
      envio               TEXT DEFAULT 'Sin costo dentro de CABA y Buenos Aires (primer cordón)',
      validez_presupuesto INTEGER DEFAULT 7,
      notas               TEXT,
      fecha_alta          TEXT
    )
  `);

  await client.execute(`ALTER TABLE clientes ADD COLUMN produccion TEXT`)
    .catch(e => { if (!String(e.message || e).includes('duplicate column')) console.error('ALTER clientes produccion:', e); });

  await client.execute(`
    CREATE TABLE IF NOT EXISTS propuestas (
      id                   INTEGER PRIMARY KEY AUTOINCREMENT,
      cliente_id           INTEGER,
      cliente_nombre       TEXT DEFAULT '',
      estado               TEXT NOT NULL DEFAULT 'borrador',
      productos            TEXT DEFAULT '[]',
      cliente_form         TEXT DEFAULT '{}',
      fecha_creacion       TEXT NOT NULL,
      fecha_actualizacion  TEXT NOT NULL
    )
  `);

  await client.execute(`
    CREATE TABLE IF NOT EXISTS proveedores (
      id                 INTEGER PRIMARY KEY AUTOINCREMENT,
      nombre             TEXT NOT NULL,
      nombre_normalizado TEXT NOT NULL UNIQUE,
      creado_at          TEXT DEFAULT (datetime('now'))
    )
  `);

  // Sesiones del admin: así sobreviven a los reinicios del servidor (ver lib/sesionesTurso.js).
  await client.execute(`
    CREATE TABLE IF NOT EXISTS sesiones (
      sid    TEXT PRIMARY KEY,
      datos  TEXT NOT NULL,
      expira INTEGER NOT NULL
    )
  `);

  // Copia de cada solicitud de cotización que llega desde la web, aunque el mail no salga.
  await client.execute(`
    CREATE TABLE IF NOT EXISTS consultas (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      fecha         TEXT NOT NULL,
      nombre        TEXT DEFAULT '',
      empresa       TEXT DEFAULT '',
      email         TEXT DEFAULT '',
      telefono      TEXT DEFAULT '',
      area          TEXT DEFAULT '',
      fecha_entrega TEXT DEFAULT '',
      comentarios   TEXT DEFAULT '',
      productos     TEXT DEFAULT '[]',
      envio         TEXT DEFAULT 'pendiente',
      atendida      INTEGER NOT NULL DEFAULT 0
    )
  `);

  // Presupuestos enviados a clientes: copia fija de la propuesta tal como se envió,
  // una fila por mail de destino. El cliente los ve en /mis-presupuestos.
  await client.execute(`
    CREATE TABLE IF NOT EXISTS presupuestos_enviados (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      propuesta_id   INTEGER NOT NULL,
      email          TEXT NOT NULL,
      cliente_nombre TEXT DEFAULT '',
      fecha_envio    TEXT NOT NULL,
      datos          TEXT NOT NULL,
      UNIQUE (propuesta_id, email)
    )
  `);
  await client.execute('CREATE INDEX IF NOT EXISTS idx_presupuestos_enviados_email ON presupuestos_enviados (email)');

  // Códigos de un solo uso para que el cliente entre con su mail (se guarda solo el hash).
  await client.execute(`
    CREATE TABLE IF NOT EXISTS codigos_acceso (
      email    TEXT PRIMARY KEY,
      hash     TEXT NOT NULL,
      expira   INTEGER NOT NULL,
      intentos INTEGER NOT NULL DEFAULT 0,
      creado   INTEGER NOT NULL
    )
  `);

  for (const nombre of ['Zecat', 'Stocksur', 'Xtrade', 'Improm', 'Nuevas Formas', 'Maya']) {
    await client.execute({
      sql: 'INSERT OR IGNORE INTO proveedores (nombre, nombre_normalizado) VALUES (?, ?)',
      args: [nombre, normalizeProveedor(nombre)],
    });
  }
}

async function getProductos({ soloPublicados = false, cat = null, q = null } = {}) {
  let sql = 'SELECT * FROM productos';
  const args = [];
  const where = [];
  if (soloPublicados) where.push("estado = 'publicado'");
  if (cat)  { where.push('categoria = ?'); args.push(cat); }
  if (q) {
    if (soloPublicados) {
      where.push('(nombre LIKE ? OR codigo LIKE ? OR descripcion LIKE ?)');
      const like = `%${q}%`;
      args.push(like, like, like);
    } else {
      // En el admin también se busca por el código y el nombre que usa el proveedor.
      where.push('(nombre LIKE ? OR codigo LIKE ? OR descripcion LIKE ? OR referencia_proveedor LIKE ?)');
      const like = `%${q}%`;
      args.push(like, like, like, like);
    }
  }
  if (where.length) sql += ' WHERE ' + where.join(' AND ');
  sql += ' ORDER BY id DESC';
  return query(sql, args);
}

async function getProductoById(id) {
  return queryOne('SELECT * FROM productos WHERE id = ?', [id]);
}

async function insertProducto(data) {
  const row = serializeRow({
    ...data,
    fecha_carga: data.fecha_carga || new Date().toISOString(),
    created_at: new Date().toISOString(),
  });
  delete row.id;
  row.updated_at = new Date().toISOString();
  const cols = Object.keys(row);
  const result = await client.execute({
    sql: `INSERT INTO productos (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`,
    args: cols.map(c => row[c]),
  });
  return getProductoById(Number(result.lastInsertRowid));
}

async function updateProducto(id, data) {
  const row = serializeRow(data);
  delete row.id;
  delete row.created_at;
  row.updated_at = new Date().toISOString();
  const cols = Object.keys(row);
  await client.execute({
    sql: `UPDATE productos SET ${cols.map(c => `${c} = ?`).join(', ')} WHERE id = ?`,
    args: [...cols.map(c => row[c]), id],
  });
  return getProductoById(id);
}

async function deleteProducto(id) {
  await client.execute({ sql: 'DELETE FROM productos WHERE id = ?', args: [id] });
}

async function getProductoByCodigo(codigo) {
  return queryOne('SELECT * FROM productos WHERE codigo = ?', [codigo]);
}

async function getMarcas() {
  return query('SELECT * FROM marcas ORDER BY nombre ASC');
}

async function getMarcaById(id) {
  return queryOne('SELECT * FROM marcas WHERE id = ?', [id]);
}

async function insertMarca(data) {
  const result = await client.execute({
    sql: 'INSERT INTO marcas (nombre, logo_url) VALUES (?, ?)',
    args: [data.nombre, data.logo_url || ''],
  });
  return getMarcaById(Number(result.lastInsertRowid));
}

async function updateMarca(id, data) {
  await client.execute({
    sql: 'UPDATE marcas SET nombre = ?, logo_url = ? WHERE id = ?',
    args: [data.nombre, data.logo_url || '', id],
  });
  return getMarcaById(id);
}

async function deleteMarca(id) {
  await client.execute({ sql: 'DELETE FROM marcas WHERE id = ?', args: [id] });
}

const CLIENTE_COLS = ['razon_social','contacto','cargo','email','telefono','condicion_pago','plazo_entrega','envio','validez_presupuesto','notas'];

async function getClientes(q = null) {
  let sql = 'SELECT * FROM clientes';
  const args = [];
  if (q) { sql += ' WHERE razon_social LIKE ?'; args.push(`%${q}%`); }
  sql += ' ORDER BY razon_social ASC';
  return query(sql, args);
}

async function getClienteById(id) {
  return queryOne('SELECT * FROM clientes WHERE id = ?', [id]);
}

async function insertCliente(data) {
  const row = {};
  for (const c of [...CLIENTE_COLS, 'fecha_alta']) if (data[c] !== undefined) row[c] = data[c];
  const keys = Object.keys(row);
  const result = await client.execute({
    sql: `INSERT INTO clientes (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`,
    args: keys.map(k => row[k]),
  });
  return getClienteById(Number(result.lastInsertRowid));
}

async function updateCliente(id, data) {
  const row = {};
  for (const c of CLIENTE_COLS) if (data[c] !== undefined) row[c] = data[c];
  const keys = Object.keys(row);
  await client.execute({
    sql: `UPDATE clientes SET ${keys.map(c => `${c} = ?`).join(', ')} WHERE id = ?`,
    args: [...keys.map(k => row[k]), id],
  });
  return getClienteById(id);
}

async function deleteCliente(id) {
  await client.execute({ sql: 'DELETE FROM clientes WHERE id = ?', args: [id] });
}

async function getPropuestas() {
  return query(
    `SELECT p.id, p.cliente_id, p.cliente_nombre, p.estado, p.fecha_creacion, p.fecha_actualizacion,
            COALESCE(json_array_length(p.productos), 0) AS cantidad_productos,
            (SELECT COUNT(*) FROM presupuestos_enviados e WHERE e.propuesta_id = p.id) AS envios,
            (SELECT MIN(fecha_envio) FROM presupuestos_enviados e WHERE e.propuesta_id = p.id) AS envio_mas_viejo
     FROM propuestas p
     ORDER BY p.fecha_actualizacion DESC`
  );
}

async function getPropuestaById(id) {
  const row = await queryOne('SELECT * FROM propuestas WHERE id = ?', [id]);
  if (!row) return null;
  try { row.productos    = JSON.parse(row.productos    || '[]'); } catch { row.productos    = []; }
  try { row.cliente_form = JSON.parse(row.cliente_form || '{}'); } catch { row.cliente_form = {}; }
  return row;
}

async function insertPropuesta(data) {
  const now = new Date().toISOString();
  const clienteNombre = (data.cliente_form && data.cliente_form.razon_social) || data.cliente_nombre || '';
  const result = await client.execute({
    sql: `INSERT INTO propuestas (cliente_id, cliente_nombre, estado, productos, cliente_form, fecha_creacion, fecha_actualizacion)
          VALUES (?, ?, ?, ?, ?, ?, ?)`,
    args: [
      data.cliente_id || null,
      clienteNombre,
      data.estado || 'borrador',
      JSON.stringify(data.productos    || []),
      JSON.stringify(data.cliente_form || {}),
      now,
      now,
    ],
  });
  return getPropuestaById(Number(result.lastInsertRowid));
}

async function updatePropuesta(id, data) {
  const now = new Date().toISOString();
  const clienteNombre = (data.cliente_form && data.cliente_form.razon_social) || data.cliente_nombre || '';
  await client.execute({
    sql: `UPDATE propuestas SET cliente_id = ?, cliente_nombre = ?, estado = COALESCE(?, estado), productos = ?, cliente_form = ?, fecha_actualizacion = ?
          WHERE id = ?`,
    args: [
      data.cliente_id !== undefined ? data.cliente_id : null,
      clienteNombre,
      data.estado || null,
      JSON.stringify(data.productos    || []),
      JSON.stringify(data.cliente_form || {}),
      now,
      id,
    ],
  });
  return getPropuestaById(id);
}

async function deletePropuesta(id) {
  // Si se borra la propuesta, también deja de verse en la página de los clientes.
  await client.execute({ sql: 'DELETE FROM presupuestos_enviados WHERE propuesta_id = ?', args: [id] });
  await client.execute({ sql: 'DELETE FROM propuestas WHERE id = ?', args: [id] });
}

// ── Presupuestos enviados (lo que ve cada cliente en /mis-presupuestos) ──

// Solo estos datos de cada producto pasan a la copia que ve el cliente.
// Así nunca se filtran datos internos (proveedor, costo, códigos del proveedor).
const CAMPOS_PRODUCTO_CLIENTE = ['id', 'nombre', 'codigo', 'descripcion', 'emoji', 'foto', 'fotos', 'marca_id',
  'badges', 'material', 'medidas', 'colores', 'manual'];
const CAMPOS_TRAMO_CLIENTE = ['impresion', 'cantidad', 'precioUnitario', 'total'];
const CAMPOS_CLIENTE_FORM = ['razon_social', 'contacto', 'validez_presupuesto', 'condicion_pago', 'plazo_entrega',
  'produccion', 'envio', 'incluir_total'];

function elegir(obj, campos) {
  const out = {};
  for (const c of campos) if (obj && obj[c] !== undefined) out[c] = obj[c];
  return out;
}

function copiaParaCliente(propuesta) {
  const productos = (propuesta.productos || []).map(p => {
    const prod = elegir(p, CAMPOS_PRODUCTO_CLIENTE);
    const tramos = (Array.isArray(p.tramos) && p.tramos.length) ? p.tramos : [p];
    prod.tramos = tramos.map(t => elegir(t, CAMPOS_TRAMO_CLIENTE));
    return prod;
  });
  return { productos, cliente_form: elegir(propuesta.cliente_form || {}, CAMPOS_CLIENTE_FORM) };
}

// Guarda la versión actual de la propuesta como enviada a cada mail.
// Si ya se había enviado al mismo mail, se reemplaza por esta versión.
async function registrarEnvio(propuesta, emails) {
  const fecha = new Date().toISOString();
  const datos = JSON.stringify(copiaParaCliente(propuesta));
  const nombre = (propuesta.cliente_form && propuesta.cliente_form.razon_social) || propuesta.cliente_nombre || '';
  for (const email of emails) {
    await client.execute({
      sql: `INSERT INTO presupuestos_enviados (propuesta_id, email, cliente_nombre, fecha_envio, datos)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(propuesta_id, email) DO UPDATE SET
              cliente_nombre = excluded.cliente_nombre, fecha_envio = excluded.fecha_envio, datos = excluded.datos`,
      args: [propuesta.id, email, nombre, fecha, datos],
    });
  }
  await client.execute({ sql: "UPDATE propuestas SET estado = 'enviada' WHERE id = ?", args: [propuesta.id] });
}

async function getEnviosDePropuesta(propuestaId) {
  const r = await client.execute({
    sql: 'SELECT id, email, fecha_envio FROM presupuestos_enviados WHERE propuesta_id = ? ORDER BY email',
    args: [propuestaId],
  });
  return r.rows.map(row => ({ ...row }));
}

async function quitarEnvio(propuestaId, envioId) {
  await client.execute({
    sql: 'DELETE FROM presupuestos_enviados WHERE id = ? AND propuesta_id = ?',
    args: [envioId, propuestaId],
  });
  const r = await client.execute({ sql: 'SELECT COUNT(*) AS n FROM presupuestos_enviados WHERE propuesta_id = ?', args: [propuestaId] });
  if (Number(r.rows[0].n) === 0) {
    await client.execute({ sql: "UPDATE propuestas SET estado = 'borrador' WHERE id = ? AND estado = 'enviada'", args: [propuestaId] });
  }
}

async function hayPresupuestosParaEmail(email) {
  const r = await client.execute({ sql: 'SELECT 1 FROM presupuestos_enviados WHERE email = ? LIMIT 1', args: [email] });
  return r.rows.length > 0;
}

async function getPresupuestosDeEmail(email) {
  const r = await client.execute({
    sql: `SELECT id, propuesta_id, cliente_nombre, fecha_envio,
                 COALESCE(json_array_length(json_extract(datos, '$.productos')), 0) AS cantidad_productos
          FROM presupuestos_enviados WHERE email = ? ORDER BY fecha_envio DESC`,
    args: [email],
  });
  return r.rows.map(row => ({ ...row }));
}

async function getPresupuestoDeEmail(id, email) {
  const r = await client.execute({
    sql: 'SELECT id, propuesta_id, cliente_nombre, fecha_envio, datos FROM presupuestos_enviados WHERE id = ? AND email = ?',
    args: [id, email],
  });
  const row = r.rows[0];
  if (!row) return null;
  let datos = {};
  try { datos = JSON.parse(row.datos || '{}'); } catch {}
  return { id: row.id, propuesta_id: row.propuesta_id, cliente_nombre: row.cliente_nombre, fecha_envio: row.fecha_envio, ...datos };
}

// ── Códigos de acceso de un solo uso ──

async function guardarCodigo(email, hash, expira) {
  await client.execute({
    sql: `INSERT INTO codigos_acceso (email, hash, expira, intentos, creado) VALUES (?, ?, ?, 0, ?)
          ON CONFLICT(email) DO UPDATE SET hash = excluded.hash, expira = excluded.expira, intentos = 0, creado = excluded.creado`,
    args: [email, hash, expira, Date.now()],
  });
  // Limpieza de códigos vencidos hace más de un día
  await client.execute({ sql: 'DELETE FROM codigos_acceso WHERE expira < ?', args: [Date.now() - 24 * 60 * 60 * 1000] });
}

async function getCodigo(email) {
  const r = await client.execute({ sql: 'SELECT * FROM codigos_acceso WHERE email = ?', args: [email] });
  return r.rows[0] ? { ...r.rows[0] } : null;
}

async function sumarIntentoCodigo(email) {
  await client.execute({ sql: 'UPDATE codigos_acceso SET intentos = intentos + 1 WHERE email = ?', args: [email] });
}

async function borrarCodigo(email) {
  await client.execute({ sql: 'DELETE FROM codigos_acceso WHERE email = ?', args: [email] });
}

async function getProveedores() {
  return query('SELECT * FROM proveedores ORDER BY nombre ASC');
}

async function getCanonicoProveedor(nombre) {
  const norm = normalizeProveedor(nombre);
  if (!norm) return (nombre || '').trim();
  const p = await queryOne('SELECT nombre FROM proveedores WHERE nombre_normalizado = ?', [norm]);
  return p ? p.nombre : (nombre || '').trim();
}

async function checkYPromoverProveedor(nombre) {
  const norm = normalizeProveedor(nombre);
  if (!norm) return null;
  const existente = await queryOne('SELECT id FROM proveedores WHERE nombre_normalizado = ?', [norm]);
  if (existente) return null;
  const todos = await query("SELECT id, proveedor FROM productos WHERE proveedor != ''");
  const coinciden = todos.filter(r => normalizeProveedor(r.proveedor) === norm);
  const idsDistintos = [...new Set(coinciden.map(r => r.id))];
  if (idsDistintos.length < PROVEEDOR_PROMOCION_UMBRAL) return null;
  const canonico = coinciden.sort((a, b) => a.id - b.id)[0].proveedor.trim();
  await client.execute({
    sql: 'INSERT OR IGNORE INTO proveedores (nombre, nombre_normalizado) VALUES (?, ?)',
    args: [canonico, norm],
  });
  for (const r of coinciden) {
    if (r.proveedor !== canonico) {
      await client.execute({ sql: 'UPDATE productos SET proveedor = ? WHERE id = ?', args: [canonico, r.id] });
    }
  }
  return { nombre: canonico, conteo: idsDistintos.length };
}

async function getProveedoresCandidatos() {
  const promovidos = await query('SELECT nombre_normalizado FROM proveedores');
  const normsPromovidos = new Set(promovidos.map(p => p.nombre_normalizado));
  const todos = await query("SELECT id, proveedor FROM productos WHERE proveedor != ''");
  const grupos = {};
  for (const r of todos) {
    const norm = normalizeProveedor(r.proveedor);
    if (!norm || normsPromovidos.has(norm)) continue;
    if (!grupos[norm]) grupos[norm] = { ids: new Set(), primerNombre: r.proveedor, primerId: r.id };
    grupos[norm].ids.add(r.id);
    if (r.id < grupos[norm].primerId) { grupos[norm].primerId = r.id; grupos[norm].primerNombre = r.proveedor; }
  }
  return Object.entries(grupos)
    .filter(([, g]) => g.ids.size >= PROVEEDOR_PROMOCION_UMBRAL)
    .map(([norm, g]) => ({ nombre: g.primerNombre, nombre_normalizado: norm, conteo: g.ids.size }))
    .sort((a, b) => b.conteo - a.conteo);
}

async function getProductosANormalizar() {
  const promovidos = await query('SELECT nombre, nombre_normalizado FROM proveedores');
  const todos = await query("SELECT id, codigo, nombre, proveedor FROM productos WHERE proveedor != ''");
  const ajustes = [];
  for (const r of todos) {
    const norm = normalizeProveedor(r.proveedor);
    const prom = promovidos.find(p => p.nombre_normalizado === norm);
    if (prom && r.proveedor !== prom.nombre) {
      ajustes.push({ id: r.id, codigo: r.codigo, nombre: r.nombre, de: r.proveedor, a: prom.nombre });
    }
  }
  return ajustes;
}

async function normalizarProductosExistentes() {
  const ajustes = await getProductosANormalizar();
  for (const a of ajustes) {
    await client.execute({ sql: 'UPDATE productos SET proveedor = ? WHERE id = ?', args: [a.a, a.id] });
  }
  return ajustes;
}

async function promoverRetroactivo() {
  const ajustes = await normalizarProductosExistentes();
  const candidatos = await getProveedoresCandidatos();
  const promovidos = [];
  for (const c of candidatos) {
    const promovido = await checkYPromoverProveedor(c.nombre);
    if (promovido) promovidos.push(promovido);
  }
  return { ajustes, promovidos };
}

// ── Consultas (solicitudes de cotización de la web) ──

async function insertConsulta(c) {
  const r = await client.execute({
    sql: `INSERT INTO consultas (fecha, nombre, empresa, email, telefono, area, fecha_entrega, comentarios, productos, envio)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pendiente')`,
    args: [new Date().toISOString(), c.nombre, c.empresa, c.email, c.telefono, c.area, c.fecha, c.comentarios, JSON.stringify(c.productos || [])],
  });
  return Number(r.lastInsertRowid);
}

async function marcarEnvioConsulta(id, envio) {
  await client.execute({ sql: 'UPDATE consultas SET envio = ? WHERE id = ?', args: [envio, id] });
}

async function getConsultas(limite = 300) {
  const r = await client.execute({ sql: 'SELECT * FROM consultas ORDER BY id DESC LIMIT ?', args: [limite] });
  return r.rows.map(row => {
    const o = { ...row };
    try { o.productos = JSON.parse(o.productos || '[]'); } catch { o.productos = []; }
    o.atendida = !!Number(o.atendida);
    return o;
  });
}

async function setConsultaAtendida(id, atendida) {
  await client.execute({ sql: 'UPDATE consultas SET atendida = ? WHERE id = ?', args: [atendida ? 1 : 0, id] });
}

function getClient() {
  return client;
}

module.exports = {
  initDb, getClient,
  insertConsulta, marcarEnvioConsulta, getConsultas, setConsultaAtendida,
  getProductos, getProductoById, insertProducto, updateProducto, deleteProducto, getProductoByCodigo,
  getMarcas, getMarcaById, insertMarca, updateMarca, deleteMarca,
  getClientes, getClienteById, insertCliente, updateCliente, deleteCliente,
  getPropuestas, getPropuestaById, insertPropuesta, updatePropuesta, deletePropuesta,
  registrarEnvio, getEnviosDePropuesta, quitarEnvio,
  hayPresupuestosParaEmail, getPresupuestosDeEmail, getPresupuestoDeEmail,
  guardarCodigo, getCodigo, sumarIntentoCodigo, borrarCodigo,
  getProveedores, getCanonicoProveedor, checkYPromoverProveedor,
  getProveedoresCandidatos, getProductosANormalizar, normalizarProductosExistentes, promoverRetroactivo,
};
