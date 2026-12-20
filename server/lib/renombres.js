// Cambios de nombre únicos, aprobados por Gilda el 20/12/2026 (nombres propios repetidos).
// Se aplican al arrancar y solo si el producto todavía tiene el nombre viejo, así que
// correrlos de nuevo no cambia nada y no pisa un nombre que se haya editado en el admin.
const { purgeCatalogCache } = require('./cloudflare');

const RENOMBRES = [
  ['PP-884', 'Mug térmico Cumbre 600 ml', 'Mug térmico Lenga 600 ml'],
  ['PP-887', 'Botella térmica Cumbre 840 ml', 'Botella térmica Nevado 840 ml'],
  ['PP-885', 'Botella Eclipse 780 ml', 'Botella Laguna 780 ml'],
  ['PP-819', 'Termo Hydro 1000 ml', 'Termo Quebracho 1000 ml'],
  ['PP-767', 'Cuaderno Jotter A5', 'Cuaderno Tilo A5'],
  ['PP-536', 'Mochila Urban 7', 'Mochila Palermo'],
  ['PP-812', 'Bolígrafo Urban', 'Bolígrafo Ombú'],
  ['PP-426', 'Mochila Eco Urban', 'Mochila Eco Paraná'],
  ['PP206', 'Mug Urbano 400 ml', 'Mug Molino 400 ml'],
  ['PP-651', 'Vaso Pop de Bambú', 'Vaso Junco de bambú'],
  ['PP-652', 'Vaso Party XL 750 ml', 'Vaso Carnaval 750 ml'],
  ['PP-669', 'Cuaderno A7 Link', 'Cuaderno A7 Brújula'],
  ['PP-761', 'Identificador de equipaje de aluminio Travel Tag', 'Identificador de equipaje de aluminio Rumbo'],
  ['PP-667', 'Bolígrafo Croma II', 'Bolígrafo Prisma'],
  ['PP295', 'Cuaderno Nórdico A5', 'Cuaderno Fiordo A5'],
  ['PP266', 'Bolígrafo Curvo', 'Bolígrafo Arco'],
  ['PP-548', 'Botella térmica DualSip', 'Botella térmica DualSip 591 ml'],
  ['PP-478', 'Botella Térmica DualSip', 'Botella térmica DualSip 710 ml'],
  ['PP-763', 'Bolígrafo Parker IM', 'Bolígrafo Parker IM Negro'],
  ['PP-753', 'Bolígrafo Parker IM', 'Pluma Parker IM'],
  ['PP373', 'Bolígrafo Parker IM', 'Bolígrafo Parker IM Plateado'],
];

async function aplicarRenombres(client) {
  let cambiados = 0;
  const ahora = new Date().toISOString();
  for (const [codigo, viejo, nuevo] of RENOMBRES) {
    try {
      const r = await client.execute({
        sql: 'UPDATE productos SET nombre = ?, updated_at = ? WHERE codigo = ? AND TRIM(nombre) = ?',
        args: [nuevo, ahora, codigo, viejo],
      });
      if (r.rowsAffected) { cambiados += r.rowsAffected; console.log(`[renombres] ${codigo}: "${viejo}" → "${nuevo}"`); }
    } catch (err) {
      console.error(`[renombres] ${codigo} falló:`, err.message);
    }
  }
  if (cambiados) {
    console.log(`[renombres] ${cambiados} productos renombrados`);
    purgeCatalogCache();
  }
  return cambiados;
}

module.exports = { aplicarRenombres, RENOMBRES };
