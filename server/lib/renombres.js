// Cambios de nombre únicos, aprobados por Gilda el 20/12/2026 (nombres repetidos).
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
  // Segunda tanda (nombres genéricos idénticos).
  ['PP359', 'Bolígrafo Plástico', 'Bolígrafo Nácar'],
  ['PP358', 'Bolígrafo Plástico', 'Bolígrafo Destello'],
  ['PP280', 'Bolígrafo Plástico', 'Bolígrafo Timón'],
  ['PP250', 'Bolígrafo Plástico', 'Bolígrafo Riel'],
  ['PP227', 'Bolígrafo Plástico', 'Bolígrafo Brillo'],
  ['PP209', 'Bolígrafo Plástico', 'Bolígrafo Mirador'],
  ['PP192', 'Bolígrafo Plástico', 'Bolígrafo Acento'],
  ['PP071', 'Bolígrafo Plástico', 'Bolígrafo Sauce'],
  ['PP040', 'Bolígrafo Plástico', 'Bolígrafo Roble'],
  ['PP023', 'Bolígrafo Plástico', 'Bolígrafo Contraste'],
  ['PP288', 'Bolígrafo Metálico', 'Bolígrafo Perla'],
  ['PP074', 'Bolígrafo Metálico', 'Bolígrafo Chispa'],
  ['PP072', 'Bolígrafo Metálico', 'Bolígrafo Satén'],
  ['PP321', 'Bolígrafo Ecológico', 'Bolígrafo Brote'],
  ['PP067', 'Bolígrafo Ecológico', 'Bolígrafo Raíz'],
  ['PP142', 'Set Parrillero', 'Set parrillero Brasa'],
  ['PP141', 'Set Parrillero', 'Set parrillero Tranquera'],
  ['PP140', 'Set Parrillero', 'Set parrillero Quincho'],
  ['PP139', 'Set Parrillero', 'Set parrillero Leña'],
  ['PP138', 'Set Parrillero', 'Set parrillero Rescoldo'],
  ['PP137', 'Set Parrillero', 'Set parrillero Hornero'],
  ['PP360', 'Botella', 'Botella Arroyo 650 ml'],
  ['PP344', 'Botella', 'Botella Manantial 550 ml'],
  ['PP032', 'Botella', 'Botella Cascada 750 ml'],
  ['PP031', 'Botella', 'Botella Vertiente 550 ml'],
  ['PP-543', 'Botella de aluminio', 'Botella de aluminio Lirio 500 ml'],
  ['PP-508', 'Botella de Aluminio', 'Botella de aluminio Colibrí 640 ml'],
  ['PP-506', 'Botella de Aluminio', 'Botella de aluminio Huella 700 ml'],
  ['PP-554', 'Vaso térmico', 'Vaso térmico Arena 591 ml'],
  ['PP-527', 'Vaso Térmico', 'Vaso térmico Rocío 350 ml'],
  ['PP210', 'Vaso Térmico', 'Vaso térmico Aljibe 355 ml'],
  ['PP200', 'Kit Matero', 'Kit matero Rancho'],
  ['PP135', 'Kit Matero', 'Kit matero Fogata'],
  ['PP106', 'Kit Matero', 'Kit matero Estancia'],
  ['PP350', 'Mate Autocebante', 'Mate autocebante Litoral 500 cc'],
  ['PP044', 'Mate Autocebante', 'Mate autocebante Sierra 550 ml'],
  ['PP-530', 'Mochila porta notebook', 'Mochila porta notebook Telar'],
  ['PP-528', 'Mochila porta notebook', 'Mochila porta notebook Trébol'],
  ['PP332', 'Mochila porta notebook', 'Mochila porta notebook Bastión'],
  ['PP079', 'Mochila porta notebook', 'Mochila porta notebook Pampero'],
  ['PP-541', 'Mochila porta notebook con USB', 'Mochila porta notebook Cerrojo con USB'],
  ['PP249', 'Mochila Porta Notebook con USB', 'Mochila porta notebook Aguacero con USB'],
  ['PP351', 'Mochila portanotebook', 'Mochila portanotebook Cóndor 32 L'],
  ['PP065', 'Mochila portanotebook', 'Mochila portanotebook Sendero 16 L'],
  ['PP330', 'Mochila', 'Mochila Travesía'],
  ['PP185', 'Mochila', 'Mochila Andén 15 L'],
  ['PP129', 'Mochila', 'Mochila Granito'],
  ['PP163', 'Portadoc', 'Portadoc Índigo'],
  ['PP162', 'Portadoc', 'Portadoc Carbón'],
  ['PP161', 'Portadoc', 'Portadoc Niebla'],
  ['PP160', 'Portadoc', 'Portadoc Cristal'],
  ['PP-522', 'Eco Bolsa 30x40x10 cm.', 'Eco bolsa Feria 30x40x10 cm'],
  ['PP-521', 'Eco Bolsa 30x40x10 cm.', 'Eco bolsa Paseo 30x40x10 cm'],
  ['PP284', 'Ecobolsa 30x40x10', 'Eco bolsa Mercado 30x40x10 cm'],
  ['PP272', 'Identificador de Valija', 'Identificador de valija Escala'],
  ['PP021', 'Identificador de Valija', 'Identificador de valija Destino'],
  ['PP-659', 'Cable 4 en 1', 'Cable 4 en 1 Liana'],
  ['PP-657', 'Cable 4 en 1', 'Cable 4 en 1 Órbita'],
  ['PP-621', 'Parlante', 'Parlante Hoja'],
  ['PP348', 'Parlante', 'Parlante Lazo'],
  ['PP-620', 'Auriculares inalámbricos', 'Auriculares inalámbricos Pulso'],
  ['PP035', 'Auriculares Inalámbricos', 'Auriculares inalámbricos Tango'],
  ['PP104', 'Rompevientos con Capucha', 'Rompevientos Sudestada'],
  ['PP098', 'Rompevientos con Capucha', 'Rompevientos Zonda'],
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
