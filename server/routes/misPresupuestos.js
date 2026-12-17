// Página "Mis presupuestos": cada cliente entra con su mail y un código de un solo uso
// que le llega por mail (sin contraseña) y ve solo los presupuestos que se le enviaron.
//
// Cuidados de seguridad:
// - La respuesta al pedir el código es siempre la misma, exista o no el mail,
//   y el mail sale en segundo plano: no se puede averiguar qué mails son clientes.
// - Solo se manda código a mails que tienen al menos un presupuesto enviado.
// - El código vence a los 10 minutos, admite 5 intentos y se borra al usarlo.
// - En la base se guarda solo un hash del código, nunca el código.
// - Límite de pedidos por visitante y en total, para no gastar el cupo de mails.
const router = require('express').Router();
const crypto = require('crypto');
const { Resend } = require('resend');
const { crearLimite, limitar } = require('../middleware/limite');
const db = require('../db');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const REMITENTE = 'PromoPlanet <noreply@contact.promoplanet.ar>';
const VENCE_MS = 10 * 60 * 1000;
const MAX_INTENTOS = 5;
const ESPERA_REENVIO_MS = 60 * 1000;
const MSG_CODIGO = 'Si ese mail tiene presupuestos nuestros, en unos minutos te llega un código para ingresar. Revisá también la carpeta de correo no deseado.';
const MSG_CODIGO_MALO = 'El código no es correcto o ya venció. Revisalo o pedí uno nuevo.';

// Hasta 5 pedidos de código cada 15 minutos por visitante y 30 por hora en total.
const limitePedidos = limitar(
  { max: 5, ventanaMs: 15 * 60 * 1000 },
  'Pediste varios códigos seguidos. Esperá unos minutos y probá de nuevo.'
);
const limitePedidosTotal = crearLimite({ max: Infinity, ventanaMs: 60 * 60 * 1000, maxTotal: 30 });

// Hasta 10 intentos de código cada 15 minutos por visitante.
const intentosFallidos = crearLimite({ max: 10, ventanaMs: 15 * 60 * 1000, maxTotal: 200 });

function normalizarEmail(v) {
  return String(v == null ? '' : v).trim().toLowerCase().slice(0, 160);
}

function hashCodigo(email, codigo) {
  return crypto.createHmac('sha256', process.env.SESSION_SECRET || '').update(`${email}:${codigo}`).digest('hex');
}

function iguales(a, b) {
  const ha = Buffer.from(String(a), 'hex');
  const hb = Buffer.from(String(b), 'hex');
  return ha.length === hb.length && crypto.timingSafeEqual(ha, hb);
}

function cuerpoMail(codigo) {
  return `
    <div style="font-family:sans-serif;max-width:520px;margin:0 auto">
      <div style="background:#003471;padding:20px 28px;border-radius:10px 10px 0 0">
        <h1 style="color:#fff;margin:0;font-size:20px">Tu código de ingreso</h1>
        <p style="color:#00A8B4;margin:4px 0 0;font-size:13px">PromoPlanet — Mis presupuestos</p>
      </div>
      <div style="background:#f4f5f7;padding:24px 28px">
        <p style="font-size:14px;color:#1a1f2e;margin:0 0 16px">Para ver tus presupuestos, ingresá este código en la web:</p>
        <p style="font-size:32px;font-weight:700;letter-spacing:8px;color:#003471;margin:0 0 16px;text-align:center">${codigo}</p>
        <p style="font-size:13px;color:#5a6070;margin:0">El código vence en 10 minutos y sirve una sola vez.</p>
        <p style="font-size:13px;color:#5a6070;margin:12px 0 0">Si no lo pediste, podés ignorar este mail.</p>
      </div>
      <div style="padding:14px 28px;background:#fff;border-top:1px solid #e2e4e8;border-radius:0 0 10px 10px;text-align:center">
        <p style="font-size:12px;color:#999;margin:0">www.promoplanet.ar · hola@promoplanet.ar</p>
      </div>
    </div>`;
}

async function enviarCodigo(email) {
  if (!(await db.hayPresupuestosParaEmail(email))) return;

  // Si se mandó un código hace menos de un minuto, no se manda otro.
  const previo = await db.getCodigo(email);
  if (previo && Date.now() - Number(previo.creado) < ESPERA_REENVIO_MS) return;

  const codigo = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  await db.guardarCodigo(email, hashCodigo(email, codigo), Date.now() + VENCE_MS);

  if (!process.env.RESEND_API_KEY) {
    if (process.env.RENDER) {
      console.error('[mis-presupuestos] ERROR: falta RESEND_API_KEY, no se pudo mandar el código.');
      return;
    }
    console.log(`[mis-presupuestos] (modo local, sin mail) Código para ${email}: ${codigo}`);
    return;
  }

  const resend = new Resend(process.env.RESEND_API_KEY);
  const { error } = await resend.emails.send({
    from: REMITENTE,
    to: email,
    subject: `${codigo} es tu código para ver tus presupuestos de PromoPlanet`,
    html: cuerpoMail(codigo),
  });
  if (error) {
    console.error(`[mis-presupuestos] Resend rechazó el código (${error.statusCode || 's/c'} ${error.name || ''}): ${error.message}`);
  } else {
    console.log('[mis-presupuestos] Código enviado');
  }
}

router.use((req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

// Pide un código. La respuesta es la misma exista o no el mail.
router.post('/codigo', limitePedidos, (req, res) => {
  const email = normalizarEmail(req.body && req.body.email);
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'El mail no parece válido. Revisalo, por favor.' });

  if (limitePedidosTotal.excedido(req)) {
    console.warn('[mis-presupuestos] Tope total de pedidos de código alcanzado');
    return res.json({ ok: true, mensaje: MSG_CODIGO });
  }
  limitePedidosTotal.sumar(req);

  enviarCodigo(email).catch(err => console.error('[mis-presupuestos] Error al mandar el código:', err.message));
  res.json({ ok: true, mensaje: MSG_CODIGO });
});

// Verifica el código e inicia la sesión del cliente.
router.post('/ingresar', async (req, res) => {
  if (intentosFallidos.excedido(req)) {
    const min = Math.ceil(intentosFallidos.segundosRestantes(req) / 60);
    return res.status(429).json({ error: `Demasiados intentos. Probá de nuevo en ${min} ${min === 1 ? 'minuto' : 'minutos'}.` });
  }

  const email = normalizarEmail(req.body && req.body.email);
  const codigo = String((req.body && req.body.codigo) || '').replace(/\D/g, '').slice(0, 6);

  try {
    const guardado = EMAIL_RE.test(email) && codigo.length === 6 ? await db.getCodigo(email) : null;
    const valido = !!guardado
      && Number(guardado.expira) > Date.now()
      && Number(guardado.intentos) < MAX_INTENTOS
      && iguales(guardado.hash, hashCodigo(email, codigo));

    if (!valido) {
      intentosFallidos.sumar(req);
      if (guardado) await db.sumarIntentoCodigo(email);
      return res.status(401).json({ error: MSG_CODIGO_MALO });
    }

    await db.borrarCodigo(email);
    intentosFallidos.reiniciar(req);

    // Sesión nueva para el cliente (no comparte nada con una sesión anterior del mismo navegador)
    req.session.regenerate(err => {
      if (err) return res.status(500).json({ error: 'No se pudo iniciar la sesión. Probá de nuevo.' });
      req.session.clienteEmail = email;
      req.session.save(() => res.json({ ok: true, email }));
    });
  } catch (err) {
    console.error('[mis-presupuestos] Error al verificar el código:', err.message);
    res.status(500).json({ error: 'No se pudo verificar el código. Probá de nuevo en un rato.' });
  }
});

router.post('/salir', (req, res) => {
  if (!req.session) return res.json({ ok: true });
  req.session.destroy(() => res.json({ ok: true }));
});

function requireCliente(req, res, next) {
  if (req.session && typeof req.session.clienteEmail === 'string') return next();
  res.status(401).json({ error: 'Ingresá con tu mail para ver tus presupuestos.' });
}

router.get('/', requireCliente, async (req, res) => {
  try {
    const lista = await db.getPresupuestosDeEmail(req.session.clienteEmail);
    res.json({ email: req.session.clienteEmail, presupuestos: lista });
  } catch (err) {
    console.error('[mis-presupuestos] Error al listar:', err.message);
    res.status(500).json({ error: 'No se pudieron cargar tus presupuestos.' });
  }
});

router.get('/:id', requireCliente, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(404).json({ error: 'No encontrado' });
  try {
    const p = await db.getPresupuestoDeEmail(id, req.session.clienteEmail);
    if (!p) return res.status(404).json({ error: 'No encontrado' });
    res.json(p);
  } catch (err) {
    console.error('[mis-presupuestos] Error al abrir:', err.message);
    res.status(500).json({ error: 'No se pudo abrir el presupuesto.' });
  }
});

module.exports = router;
