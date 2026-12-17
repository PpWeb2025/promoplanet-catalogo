const router = require('express').Router();
const { requireAdmin } = require('../middleware/auth');
const db = require('../db');

router.get('/', requireAdmin, async (req, res) => {
  res.json(await db.getPropuestas());
});

router.get('/:id', requireAdmin, async (req, res) => {
  const p = await db.getPropuestaById(req.params.id);
  if (!p) return res.status(404).json({ error: 'No encontrado' });
  res.json(p);
});

router.post('/', requireAdmin, async (req, res) => {
  try {
    const propuesta = await db.insertPropuesta(req.body);
    res.status(201).json(propuesta);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/propuestas/:id/duplicar — guarda una copia como propuesta nueva.
// La original no se modifica.
router.post('/:id/duplicar', requireAdmin, async (req, res) => {
  const p = await db.getPropuestaById(req.params.id);
  if (!p) return res.status(404).json({ error: 'No encontrado' });
  try {
    const copia = await db.insertPropuesta({
      cliente_id:     p.cliente_id,
      cliente_nombre: p.cliente_nombre,
      estado:         'borrador',
      productos:      p.productos,
      cliente_form:   p.cliente_form,
    });
    res.status(201).json(copia);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/:id', requireAdmin, async (req, res) => {
  const p = await db.getPropuestaById(req.params.id);
  if (!p) return res.status(404).json({ error: 'No encontrado' });
  try {
    const actualizado = await db.updatePropuesta(req.params.id, req.body);
    res.json(actualizado);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Página de clientes: a qué mails se envió cada propuesta ──
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

router.get('/:id/envios', requireAdmin, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(await db.getEnviosDePropuesta(req.params.id));
});

// Marca la propuesta como enviada a uno o más mails. Se guarda una copia fija
// de la versión actual: si después se edita, el cliente sigue viendo esta
// hasta que se vuelva a marcar como enviada.
router.post('/:id/envios', requireAdmin, async (req, res) => {
  const p = await db.getPropuestaById(req.params.id);
  if (!p) return res.status(404).json({ error: 'No encontrado' });
  if (!p.productos || !p.productos.length) return res.status(400).json({ error: 'La propuesta no tiene productos.' });
  const lista = Array.isArray(req.body && req.body.emails) ? req.body.emails : [];
  const emails = [...new Set(lista.map(e => String(e || '').trim().toLowerCase()).filter(Boolean))];
  if (!emails.length) return res.status(400).json({ error: 'Ingresá al menos un mail.' });
  if (emails.length > 10) return res.status(400).json({ error: 'Se pueden cargar hasta 10 mails por vez.' });
  const malo = emails.find(e => e.length > 160 || !EMAIL_RE.test(e));
  if (malo) return res.status(400).json({ error: `El mail "${malo}" no parece válido.` });
  try {
    await db.registrarEnvio(p, emails);
    res.json(await db.getEnviosDePropuesta(p.id));
  } catch (err) {
    console.error('[propuestas] Error al registrar el envío:', err.message);
    res.status(500).json({ error: 'No se pudo guardar el envío.' });
  }
});

router.delete('/:id/envios/:envioId', requireAdmin, async (req, res) => {
  try {
    await db.quitarEnvio(req.params.id, req.params.envioId);
    res.json(await db.getEnviosDePropuesta(req.params.id));
  } catch (err) {
    console.error('[propuestas] Error al quitar el envío:', err.message);
    res.status(500).json({ error: 'No se pudo quitar.' });
  }
});

router.delete('/:id', requireAdmin, async (req, res) => {
  const p = await db.getPropuestaById(req.params.id);
  if (!p) return res.status(404).json({ error: 'No encontrado' });
  await db.deletePropuesta(req.params.id);
  res.json({ ok: true });
});

module.exports = router;
