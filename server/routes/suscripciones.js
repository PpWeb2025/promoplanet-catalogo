const router = require('express').Router();
const { limitar } = require('../middleware/limite');

// Hasta 5 suscripciones por hora por visitante y 100 por hora en total, para frenar robots.
const limiteSuscripciones = limitar(
  { max: 5, ventanaMs: 60 * 60 * 1000, maxTotal: 100 },
  'Recibimos varios pedidos seguidos desde tu conexión. Probá de nuevo en un rato.'
);

router.post('/', limiteSuscripciones, async (req, res) => {
  const { email, sitio_web } = req.body || {};

  // Campo trampa: está oculto para las personas, solo lo completan los robots.
  if (sitio_web) {
    console.log('[suscripcion] Descartada por campo trampa');
    return res.json({ ok: true });
  }

    if (!email || !email.includes('@')) {
        return res.status(400).json({ error: 'Email inválido' });
          }

            if (!process.env.BREVO_API_KEY) {
                console.log('[suscripcion] Sin API key — email recibido:', email);
                    return res.json({ ok: true, modo: 'consola' });
                      }

                        try {
                            const response = await fetch('https://api.brevo.com/v3/contacts', {
                                  method: 'POST',
                                        headers: {
                                                'accept': 'application/json',
                                                        'content-type': 'application/json',
                                                                'api-key': process.env.BREVO_API_KEY,
                                                                      },
                                                                            body: JSON.stringify({
                                                                                    email,
                                                                                            listIds: [2],
                                                                                                    updateEnabled: true,
                                                                                                          }),
                                                                                                              });
                                                                                                              
                                                                                                                  if (!response.ok && response.status !== 204) {
                                                                                                                        const err = await response.json();
                                                                                                                              if (err.code === 'DUPLICATE_PARAMETER') {
                                                                                                                                      return res.json({ ok: true, yaExistia: true });
                                                                                                                                            }
                                                                                                                                                  console.error('[suscripcion] Error Brevo:', err);
                                                                                                                                                        return res.status(500).json({ error: 'Error al registrar el email' });
                                                                                                                                                            }
                                                                                                                                                            
                                                                                                                                                                return res.json({ ok: true });
                                                                                                                                                                  } catch (err) {
                                                                                                                                                                      console.error('[suscripcion] Error de red:', err);
                                                                                                                                                                          return res.status(500).json({ error: 'Error de conexión' });
                                                                                                                                                                            }
                                                                                                                                                                            });
                                                                                                                                                                            
                                                                                                                                                                            module.exports = router;
