const router = require('express').Router();
const crypto = require('crypto');
const { crearLimite } = require('../middleware/limite');

// 5 intentos fallidos cada 15 minutos por visitante, y 50 en total entre todos,
// para frenar robots que prueban contraseñas.
const QUINCE_MIN = 15 * 60 * 1000;
const fallidos = crearLimite({ max: 5, ventanaMs: QUINCE_MIN, maxTotal: 50 });

// Compara dos textos sin que el tiempo de respuesta delate cuántas letras coinciden
function iguales(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

router.post('/login', (req, res) => {
  if (fallidos.excedido(req)) {
    const seg = fallidos.segundosRestantes(req);
    const min = Math.ceil(seg / 60);
    res.set('Retry-After', String(seg));
    return res.status(429).json({
      error: `Demasiados intentos fallidos. Probá de nuevo en ${min} ${min === 1 ? 'minuto' : 'minutos'}.`,
    });
  }

  const { username, password } = req.body || {};
  const userOk = !!username && !!process.env.ADMIN_USER && iguales(username, process.env.ADMIN_USER);
  const passOk = !!password && !!process.env.ADMIN_PASSWORD && iguales(password, process.env.ADMIN_PASSWORD);

  if (!userOk || !passOk) {
    fallidos.sumar(req);
    return res.status(401).json({ error: 'Credenciales incorrectas' });
  }

  fallidos.reiniciar(req);
  req.session.admin = true;
  res.json({ ok: true });
});

router.post('/logout', (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});

router.get('/me', (req, res) => {
  if (req.session && req.session.admin) return res.json({ ok: true });
  res.status(401).json({ error: 'No autorizado' });
});

module.exports = router;
