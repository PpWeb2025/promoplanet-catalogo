// Control de nombres repetidos en el catálogo.
//
// Regla de Gilda (20/12/2026): dos productos distintos no pueden compartir el nombre propio,
// aunque cambie la palabra del tipo ("Botella térmica Cumbre" y "Mug térmico Cumbre").
// Se compara la "palabra propia" de cada nombre: lo que queda después de sacar el tipo de
// producto, los materiales, los adjetivos comunes, las medidas y las marcas. Sin mayúsculas
// ni acentos, y con la terminación o/a/os/as unificada (Urban y Urbano, Nórdica y Nórdico).
//
// Los productos de una misma marca pueden compartir el nombre de la línea (Force 7 y Force 8,
// Coleman 3Sixty 700 y 1200), así que entre ellos solo se avisa si el nombre es idéntico.

// Palabras que describen el producto y no lo identifican. Si una palabra no está acá,
// se toma como propia.
const GENERICAS = new Set(`
a al con de del el en la las los para por sin y o u e x
accesorio accesorios acero acolchada acolchado adaptador adaptadores adhesivos aire aislante ajustable algarrobo algodon
aluminio americano ancho anillado anillo antiestres antiviento arpillera asa asado asador aromatico auricular auriculares
autocebante automatico azul backpack bala bambu bamboo banda bandeja bandolera bank barril base bateria blanca blanco
blanda block bluetooth boligrafo boligrafos bolsa bolsas bolsillo bolsillos bolso bolsos bombilla botella botellas botiquin
botinero broche bronce brocha cabezal cabina cable cables cafetera caja cajas calabaza calendario campera campero camionero
canasta canasto cantimplora capa capucha capuchon carga cargador cargadores carpeta carry cartera carton cartulina cartuchera
cedro celular ceramica cereal cerrado chaleco chata chico chica chomba cierre cinta cinturon circular clasica clasico clip
clips coco cocina colgante color colores combinada compacta compacto completo compresion conservadora convertible cooler
copas corcho cordon cortos crayones cromados cuaderno cuadernos cuadrado cuadrada cubiertos cubo cuchara cuchillo cuchillos
cuero cuerdas delantal deportiva deportivo desmontable desplegable destapador detalles diadema difusor digital display doble
documentos dual dura eco ecobolsa ecologica ecologico ecologicos ejecutiva ejecutivo elastica elastico electrico electronicos
equipaje ergonomico escolar escolares escritorio escritura esmaltado espiral espiralado espresso estacion estribo estuche
eucalipto extensible fibra fleece foto freidora friendly friselina fuelle funda funcional gancho gigante goma gorra gorro
graduacion grip gris hermetica hermetico hojas holder hub humidificador identificador iluminacion iman inalambrica inalambrico
inalambricos infinito inoxidable inteligente invertido jacquard jarro jarros juego kit kids lampara lanyard lapices lapiz laptop
largo led libreta libro licuadora lienzo liso listo litro litros llavero localizador lona lonchera lunchera madera magnetica
magnetico malla mango manija maquillaje marcapaginas marino mate matera matero mates mediano metal metalica metalico micro
microfibra microfono micropolar mini mochila mochilas mosqueton multifuncion multifuncional multiple natural negra negro
necessaire necesaire negocios niquelado notas notebook nylon organizador organizadora oversize pack papel paraguas parlante
parrillero pasaporte pescador picnic pico piezas pie pin pinceles pins plastica plastico plegable plegables poliester polar
porta portacredencial portacredenciales portadoc portafolio portaminas portamates portanotebook portataco portatil portayerba
portfolio posavasos posiciones power premium presion promocional protector protectora pulsera puntera pzs queso quesos rapido
rayadas recargable reciclada reciclado reciclados redondo redonda remera reutilizable resaltador resaltadores retractil
rigida rigido rinon roller rompevientos rosca rpet rabs abs secado senaladores set silicona silla simil sistema smart soft soporte
sorbete spa sport stickers sobre stereo tabla taco tag tapa tarjeta taza tecnologia tenedor termica termico termo termos
toalla toallon tote touch trincheta tunica twist ultra universal unisex usb utiles valija vaso vasos viaje viajero viajera
vidrio vino visor yerbera manos uv rgb tws gb mah lts ml cm mm cc kg pu pet xl
mug mugs imperial bicolor golf credencial credenciales criollo criollos criolla classic brew urbano urbana urbanos
`.split(/\s+/).filter(Boolean));

function sinAcentos(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

// Une las variantes de género y número (nordica/nordico, ceibos/ceibo). Solo recorta si
// quedan 5 letras o más, para no mezclar palabras cortas distintas (playa/play, hydra/hydro).
function raiz(palabra) {
  const corta = palabra.replace(/(os|as|o|a)$/, '');
  return corta.length >= 5 ? corta : palabra;
}

function palabrasDe(nombre) {
  return sinAcentos(nombre)
    .split(/[^a-z0-9&]+/)
    .filter(p => p.length >= 3 && !/\d/.test(p));
}

function palabrasDeMarcas(marcas) {
  const set = new Set();
  for (const m of marcas || []) {
    for (const p of palabrasDe(m && m.nombre)) set.add(p);
  }
  return set;
}

// Palabras propias del nombre, ya sin tipo, materiales, medidas ni marcas.
function palabrasPropias(nombre, marcas) {
  const deMarcas = palabrasDeMarcas(marcas);
  return [...new Set(palabrasDe(nombre).filter(p => !GENERICAS.has(p) && !deMarcas.has(p)))];
}

function nombreCompleto(nombre) {
  return sinAcentos(nombre).replace(/[\s.]+/g, ' ').trim();
}

// Devuelve los productos que ya usan el nombre, o su palabra propia.
// producto: { nombre, id (si se está editando), marca_id }
function buscarRepetidos(producto, productos, marcas) {
  const nombre = String(producto.nombre || '').trim();
  if (!nombre) return [];
  const propias = palabrasPropias(nombre, marcas);
  const raices = new Map(propias.map(p => [raiz(p), p]));
  const completo = nombreCompleto(nombre);
  const marcaId = producto.marca_id ? Number(producto.marca_id) : null;
  const deMarcas = palabrasDeMarcas(marcas);
  const salida = [];

  for (const otro of productos || []) {
    if (!otro || !otro.nombre) continue;
    if (producto.id != null && String(otro.id) === String(producto.id)) continue;
    if (nombreCompleto(otro.nombre) === completo) {
      salida.push({ id: otro.id, codigo: otro.codigo, nombre: otro.nombre, palabra: '', estado: otro.estado });
      continue;
    }
    // Misma marca: comparten el nombre de la línea a propósito.
    if (marcaId && otro.marca_id && Number(otro.marca_id) === marcaId) continue;
    let coincide = '';
    for (const p of palabrasDe(otro.nombre)) {
      if (GENERICAS.has(p) || deMarcas.has(p)) continue;
      const r = raiz(p);
      if (raices.has(r)) { coincide = raices.get(r); break; }
    }
    if (coincide) salida.push({ id: otro.id, codigo: otro.codigo, nombre: otro.nombre, palabra: coincide, estado: otro.estado });
  }
  return salida;
}

// Lista de palabras propias que ya usa el catálogo, para que la IA no las repita.
function palabrasUsadas(productos, marcas) {
  const set = new Set();
  for (const p of productos || []) {
    for (const w of palabrasPropias(p && p.nombre, marcas)) set.add(w);
  }
  return [...set].sort();
}

module.exports = { buscarRepetidos, palabrasPropias, palabrasUsadas, sinAcentos };
