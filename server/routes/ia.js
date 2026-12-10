const router = require('express').Router();
const { GoogleGenAI, Type } = require('@google/genai');
const { requireAdmin } = require('../middleware/auth');
const db = require('../db');

// Tiempo máximo para leer la página del proveedor. Si no responde, se avisa en lugar de esperar sin límite.
const TIMEOUT_PROVEEDOR_MS = 15000;

// El botón "Analizar" pide fotos y texto en paralelo, y los dos leen el mismo link.
// Se guarda la lectura unos minutos para que la página se descargue una sola vez.
const CACHE_PROVEEDOR_MS = 5 * 60 * 1000;
const _cacheProveedor = new Map();

function fetchTextoDesdeURL(url) {
  const ahora = Date.now();
  for (const [k, v] of _cacheProveedor) if (v.vence < ahora) _cacheProveedor.delete(k);
  const guardado = _cacheProveedor.get(url);
  if (guardado) return guardado.promesa;
  const promesa = leerPaginaProveedor(url);
  _cacheProveedor.set(url, { promesa, vence: ahora + CACHE_PROVEEDOR_MS });
  promesa.catch(() => _cacheProveedor.delete(url));
  return promesa;
}

// Zecat arma la página con JavaScript: el HTML llega casi vacío. Los datos del producto
// (nombre, descripción, medidas y colores de cada variante) se leen de su API pública.
async function leerZecat(url, fetch, signal) {
  const m = url.match(/zecat\.com\/detalle-producto\/(\d+)/i);
  if (!m) return null;
  const res = await fetch(`https://api.zecat.com/V1/generic_product/${m[1]}?on_demand=false`, {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; PromoPlanetBot/1.0)', Accept: 'application/json' },
    signal,
  });
  if (!res.ok) return null;
  const g = (await res.json())?.generic_product;
  if (!g?.name) return null;
  const variantes = Array.isArray(g.products) ? g.products : [];
  const colores = [...new Set(variantes.flatMap(p => [1, 2, 3]
    .filter(i => /^color$/i.test(String(p[`attribute_description_${i}`] || '').trim()))
    .map(i => String(p[`element_description_${i}`] || '').trim())
  ).filter(Boolean))];
  const d = g.dimensions || {};
  const medidas = [d.length, d.width, d.height].every(v => Number(v) > 0)
    ? `largo ${d.length} cm, ancho ${d.width} cm, alto ${d.height} cm` : '';
  return [
    `Nombre del producto en el catálogo de Zecat: ${g.name}`,
    g.description ? `Descripción del proveedor: ${g.description}` : '',
    medidas ? `Medidas del producto informadas por el proveedor: ${medidas}` : '',
    d.packagingType ? `Presentación: ${d.packagingType}` : '',
    Array.isArray(g.subattributes) && g.subattributes.length
      ? `Características del proveedor (pueden incluir la marca): ${g.subattributes.map(s => s?.name).filter(Boolean).join(', ')}` : '',
    Number(g.price) > 0 ? `Precio unitario de referencia del proveedor: $ ${g.price} (pesos argentinos, sin impuestos)` : '',
    colores.length ? `Colores disponibles (variantes del proveedor): ${colores.join(', ')}` : '',
    'Zecat no informa un código de artículo visible: el código del proveedor queda vacío.',
  ].filter(Boolean).join('\n');
}

// Datos que la página trae en formato estructurado (JSON-LD) y que la limpieza de
// HTML borraba junto con los scripts. Muchas tiendas ponen ahí nombre y descripción.
function extraerJsonLd(html) {
  const salida = [];
  for (const m of html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    let datos;
    try { datos = JSON.parse(m[1].trim()); } catch { continue; }
    const lista = Array.isArray(datos) ? datos : (datos['@graph'] || [datos]);
    for (const it of lista) {
      if (!it || !/product/i.test(String(it['@type'] || ''))) continue;
      if (it.name) salida.push(`Nombre del producto: ${it.name}`);
      if (it.description) salida.push(`Descripción: ${decodificarEntidades(String(it.description).replace(/<[^>]+>/g, ' '))}`);
      if (it.color) salida.push(`Color: ${[].concat(it.color).join(', ')}`);
      if (it.material) salida.push(`Material: ${[].concat(it.material).join(', ')}`);
      const marca = typeof it.brand === 'string' ? it.brand : it.brand?.name;
      if (marca) salida.push(`Marca: ${marca}`);
    }
  }
  return salida.join('\n');
}

// Algunos proveedores (por ejemplo Stocksur) solo muestran la marca en el logo de la foto,
// pero la nombran en el archivo de la imagen: "..._botella_nomawalk_K103_blanco.jpg".
const MARCA_ARCHIVOS = 'Nombres de archivo de las imágenes del producto (pueden incluir la marca):';
function extraerNombresDeImagenes(html) {
  const nombres = new Set();
  for (const m of html.matchAll(/<img\b[^>]*\bsrc\s*=\s*"([^"]+)"/gi)) {
    const archivo = decodeURIComponent(m[1].split('?')[0].split('/').pop() || '')
      .replace(/\.(jpe?g|png|webp|gif|avif)$/i, '')
      .replace(/[_\-.]+/g, ' ')
      .trim();
    if (archivo.length >= 4 && /[a-z]{3}/i.test(archivo)) nombres.add(archivo);
  }
  return [...nombres].slice(0, 30).join(' | ');
}

// Si la IA no reconoció la marca, la busca en los nombres de archivo de las imágenes.
// Solo acepta una marca del catálogo que aparezca escrita ahí (sin espacios ni mayúsculas).
function buscarMarcaEnArchivos(fuente, marcas) {
  const i = fuente.indexOf(MARCA_ARCHIVOS);
  if (i < 0) return null;
  const bloque = fuente.slice(i + MARCA_ARCHIVOS.length).split('\n\n')[0];
  const compacto = t => sinAcentos(t).replace(/[^a-z0-9]/g, '');
  const palabras = new Set(sinAcentos(bloque).split(/[^a-z0-9]+/).filter(Boolean));
  const unido = compacto(bloque);
  return marcas.find(m => {
    const c = compacto(m.nombre);
    if (c.length < 4) return palabras.has(c);
    return unido.includes(c);
  }) || null;
}

// Muchos proveedores muestran los colores solo como imágenes o muestras de color.
// El nombre del color suele estar en el texto alternativo, el título o un atributo de la muestra.
function extraerTextosDeOpciones(html) {
  const textos = new Set();
  for (const m of html.matchAll(/<(?:img|a|span|div|li|button|label|option|input)\b[^>]*>/gi)) {
    const tag = m[0];
    const esMuestra = /colou?r|swatch|variant|variante/i.test(tag);
    for (const a of tag.matchAll(/\b(alt|title|aria-label|data-(?:color|colour|value|name|title|original-title))\s*=\s*"([^"]{2,60})"/gi)) {
      const attr = a[1].toLowerCase();
      if (attr === 'alt' || esMuestra || attr.startsWith('data-colo')) textos.add(decodificarEntidades(a[2]).trim());
    }
  }
  const lista = [...textos].filter(t => t && !/^https?:|\.(jpe?g|png|webp|svg)$/i.test(t)).slice(0, 80);
  return lista.length ? lista.join(' | ') : '';
}

async function leerPaginaProveedor(url) {
  const { default: fetch } = await import('node-fetch');
  const control = new AbortController();
  const timer = setTimeout(() => control.abort(), TIMEOUT_PROVEEDOR_MS);
  let html;
  try {
    if (/zecat\.com/i.test(url)) {
      const zecat = await leerZecat(url, fetch, control.signal).catch(() => null);
      if (zecat) return zecat;
    }
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; PromoPlanetBot/1.0)' },
      redirect: 'follow',
      signal: control.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} al acceder a ${url}`);
    html = await res.text();
  } catch (err) {
    if (err.name === 'AbortError') throw new Error(`la página tardó más de ${TIMEOUT_PROVEEDOR_MS / 1000} segundos en responder`);
    throw err;
  } finally {
    clearTimeout(timer);
  }

  const extras = [];
  const jsonLd = extraerJsonLd(html);
  if (jsonLd) extras.push(`Datos estructurados de la página:\n${jsonLd}`);
  const opciones = extraerTextosDeOpciones(extraerContenidoPrincipal(html));
  if (opciones) extras.push(`Textos de imágenes y opciones de la página (pueden incluir los colores disponibles):\n${opciones}`);
  const archivos = extraerNombresDeImagenes(extraerContenidoPrincipal(html));
  if (archivos) extras.push(`${MARCA_ARCHIVOS}\n${archivos}`);
  const anexo = extras.length ? `\n\n${extras.join('\n\n')}` : '';

  // Primero intenta una limpieza más agresiva (sin menú, encabezado ni pie) para que
  // el límite de caracteres se use en la información del producto y no en la navegación.
  const limpio = htmlATexto(extraerContenidoPrincipal(html), true);
  const texto = limpio.length >= 300 ? limpio : htmlATexto(html, false);
  return (texto.slice(0, LIMITE_TEXTO_PROVEEDOR) + anexo).trim();
}

const LIMITE_TEXTO_PROVEEDOR = 12000;

// Si la página tiene una etiqueta <main>, se queda con ese contenido.
function extraerContenidoPrincipal(html) {
  const m = html.match(/<main[\s\S]*?<\/main>/i);
  return m ? m[0] : html;
}

function htmlATexto(html, agresivo) {
  let h = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, '')
    .replace(/<svg[\s\S]*?<\/svg>/gi, '');
  if (agresivo) {
    h = h
      .replace(/<nav[\s\S]*?<\/nav>/gi, '')
      .replace(/<header[\s\S]*?<\/header>/gi, '')
      .replace(/<footer[\s\S]*?<\/footer>/gi, '')
      .replace(/<aside[\s\S]*?<\/aside>/gi, '')
      .replace(/<form[\s\S]*?<\/form>/gi, '');
  }
  const texto = h
    .replace(/<\/(p|div|li|tr|h[1-6]|br)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  return decodificarEntidades(texto)
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .trim();
}

// Entidades HTML con nombre que aparecen en páginas de proveedores en español.
const ENTIDADES_HTML = {
  nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
  aacute: 'á', eacute: 'é', iacute: 'í', oacute: 'ó', uacute: 'ú',
  Aacute: 'Á', Eacute: 'É', Iacute: 'Í', Oacute: 'Ó', Uacute: 'Ú',
  ntilde: 'ñ', Ntilde: 'Ñ', uuml: 'ü', Uuml: 'Ü',
  iexcl: '¡', iquest: '¿', ordm: 'º', ordf: 'ª', deg: '°',
  times: '×', plusmn: '±', middot: '·', bull: '•',
  ndash: '–', mdash: '—', hellip: '…',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
  laquo: '«', raquo: '»', copy: '©', reg: '®', trade: '™',
  sup2: '²', sup3: '³', frac12: '½', euro: '€',
};

// Decodifica entidades con nombre y numéricas (&#233; y &#xE9;). Las desconocidas quedan como están.
function decodificarEntidades(texto) {
  return texto.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z][a-z0-9]*);/gi, (completa, cuerpo) => {
    if (cuerpo[0] === '#') {
      const codigo = cuerpo[1].toLowerCase() === 'x' ? parseInt(cuerpo.slice(2), 16) : parseInt(cuerpo.slice(1), 10);
      if (!Number.isFinite(codigo) || codigo < 1 || codigo > 0x10FFFF) return completa;
      return String.fromCodePoint(codigo);
    }
    return Object.prototype.hasOwnProperty.call(ENTIDADES_HTML, cuerpo) ? ENTIDADES_HTML[cuerpo] : completa;
  });
}

const MODELO_IA = process.env.GEMINI_MODEL || 'gemini-3.1-flash-lite';

const CATEGORIAS = {
  bolsos_mochilas: 'Bolsos y Mochilas',
  drinkware:       'Drinkware',
  escritorio:      'Escritorio y Oficina',
  escritura:       'Escritura',
  indumentaria:    'Indumentaria Corporativa',
  llaveros:        'Llaveros y Accesorios',
  outdoors:        'Outdoors y Fitness',
  bienestar:       'Bienestar y Autocuidado',
  packaging:       'Packaging y Presentación',
  tecnologia:      'Tecnología',
  hogar:           'Hogar y Cocina',
};

const SUBCATEGORIAS = {
  bolsos_mochilas: ['Bolsos','Maletines y portfolios','Mochilas','Necessaires y accesorios','Tote bags y bolsas','Valijas y carry on'],
  drinkware:       ['Botellas estándar','Botellas térmicas','Jarros y mugs','Mates y accesorios','Termos','Vasos reutilizables'],
  escritorio:      ['Cuadernos y agendas','Organizadores'],
  escritura:       ['Bolígrafos ecológicos','Bolígrafos metálicos','Bolígrafos plásticos','Escritura fina','Lápices','Marcadores y resaltadores'],
  indumentaria:    ['Abrigos','Delantales y pecheras','Gorras','Remeras y chombas'],
  llaveros:        ['Llaveros ecológicos','Llaveros plásticos','Llaveros metálicos','Llaveros multipropósito','Pins','Portacredenciales'],
  outdoors:        ['Camping','Gastronomía','Paraguas','Cooler y loncheras'],
  bienestar:       ['Cuidado personal','Ambientación'],
  packaging:       ['Bolsas','Cajas','Stickers'],
  tecnologia:      ['Accesorios de escritorio','Accesorios para celular','Audio','Carga y conectividad'],
  hogar:           ['Accesorios de cocina','Loncheras','Sets de vino y accesorios','Decoración'],
};

// Lista de IDs válidos generada desde CATEGORIAS (fuente única de verdad)
const CATEGORIA_IDS = Object.keys(CATEGORIAS);

// Lista completa para los prompts: ID, nombre y subcategorías de cada categoría
const CATEGORIA_LISTA = Object.entries(CATEGORIAS)
  .map(([id, nombre]) => {
    const subs = SUBCATEGORIAS[id];
    return subs?.length ? `${id} (${nombre}): subcats → ${subs.join(', ')}` : `${id} (${nombre})`;
  })
  .join('\n');

// Modelo alternativo que se usa solo si el principal sigue saturado después de los reintentos.
// Se puede cambiar con la variable GEMINI_MODEL_FALLBACK (vacía = sin respaldo).
const MODELO_IA_RESPALDO = process.env.GEMINI_MODEL_FALLBACK ?? 'gemini-3.5-flash-lite';
const ESPERAS_REINTENTO_MS = [2000, 4000];

function esSobrecarga(err) {
  return err?.status === 'UNAVAILABLE' || err?.status === 503 || err?.code === 503 ||
    /503|UNAVAILABLE|overloaded|high demand/i.test(err?.message || '');
}

const esperar = ms => new Promise(r => setTimeout(r, ms));

// Llama al modelo y, si responde "saturado", reintenta con las esperas indicadas.
async function reintentarModelo(ai, params, esperas) {
  for (let intento = 0; ; intento++) {
    try {
      return await ai.models.generateContent(params);
    } catch (err) {
      if (!esSobrecarga(err) || intento >= esperas.length) throw err;
      await esperar(esperas[intento]);
    }
  }
}

// ── Groq como IA principal ─────────────────────────────────────────────────────
// Si existe la variable GROQ_API_KEY, cada consulta va primero a Groq. Si Groq falla
// (límite, saturación, modelo dado de baja o cualquier error), se usa Gemini como hasta ahora.
// Sin GROQ_API_KEY todo funciona solo con Gemini.
// GROQ_MODEL elige el modelo de texto y GROQ_VISION_MODEL el de fotos (vacía = fotos solo con Gemini).
const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_MODELO = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';
const GROQ_MODELO_FOTOS = process.env.GROQ_VISION_MODEL ?? 'qwen/qwen3.8-27b';
const GROQ_MAX_FOTOS = 3;
const GROQ_TIMEOUT_MS = 30000;

// Convierte el pedido en formato Gemini (texto o lista de partes con fotos) al formato de Groq.
function armarMensajeGroq(contents) {
  if (typeof contents === 'string') return { contenido: contents, fotos: 0 };
  const textos = [];
  const imagenes = [];
  for (const parte of contents) {
    if (parte?.inlineData) {
      if (imagenes.length < GROQ_MAX_FOTOS) {
        imagenes.push({ type: 'image_url', image_url: { url: `data:${parte.inlineData.mimeType};base64,${parte.inlineData.data}` } });
      }
    } else if (parte?.text) {
      textos.push({ type: 'text', text: parte.text });
    }
  }
  if (!imagenes.length) return { contenido: textos.map(t => t.text).join('\n\n'), fotos: 0 };
  return { contenido: [...imagenes, ...textos], fotos: imagenes.length };
}

async function generarConGroq(params) {
  const { contenido, fotos } = armarMensajeGroq(params.contents);
  const modelo = fotos ? GROQ_MODELO_FOTOS : GROQ_MODELO;
  if (!modelo) throw new Error('Groq sin modelo de fotos configurado');
  const cuerpo = {
    model: modelo,
    messages: [{ role: 'user', content: contenido }],
    temperature: 0.4,
  };
  if (params.config?.responseMimeType === 'application/json') cuerpo.response_format = { type: 'json_object' };
  if (/gpt-oss/i.test(modelo)) cuerpo.reasoning_effort = 'low';

  const control = new AbortController();
  const corte = setTimeout(() => control.abort(), GROQ_TIMEOUT_MS);
  try {
    const res = await fetch(GROQ_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.GROQ_API_KEY}` },
      body: JSON.stringify(cuerpo),
      signal: control.signal,
    });
    if (!res.ok) {
      const detalle = (await res.text().catch(() => '')).slice(0, 300);
      throw new Error(`Groq HTTP ${res.status} (${modelo}): ${detalle}`);
    }
    const data = await res.json();
    const texto = data?.choices?.[0]?.message?.content;
    if (!texto) throw new Error(`Groq devolvió una respuesta vacía (${modelo})`);
    if (cuerpo.response_format) JSON.parse(texto); // si no es JSON válido, se pasa a Gemini
    return { text: texto, proveedor: 'groq', modelo };
  } catch (err) {
    if (err.name === 'AbortError') throw new Error(`Groq no respondió en ${GROQ_TIMEOUT_MS / 1000} s (${modelo})`);
    throw err;
  } finally {
    clearTimeout(corte);
  }
}

// Primero intenta con Groq (si está configurado). Si falla, sigue con Gemini:
// reintenta con el modelo principal y, si sigue saturado, prueba una vez con el de respaldo.
// Si el respaldo también falla, se informa el error original.
async function generarConReintento(ai, params) {
  if (process.env.GROQ_API_KEY) {
    try {
      return await generarConGroq(params);
    } catch (err) {
      console.warn('Groq falló, se usa Gemini:', err.message);
    }
  }
  try {
    return await reintentarModelo(ai, params, ESPERAS_REINTENTO_MS);
  } catch (err) {
    if (!esSobrecarga(err) || !MODELO_IA_RESPALDO || MODELO_IA_RESPALDO === params.model) throw err;
    console.warn(`Modelo ${params.model} saturado, probando con ${MODELO_IA_RESPALDO}`);
    try {
      return await reintentarModelo(ai, { ...params, model: MODELO_IA_RESPALDO }, [2000]);
    } catch (errRespaldo) {
      console.error('El modelo de respaldo también falló:', errRespaldo.message);
      throw err;
    }
  }
}

// Responde con un mensaje claro según el tipo de error de la IA.
function responderErrorIA(res, err, etiqueta, mensajeGenerico) {
  console.error(`Error IA ${etiqueta}:`, err.message);
  const msg = err.message || '';
  if (esSobrecarga(err)) {
    return res.status(503).json({
      error: 'La IA de Google está saturada en este momento. Suele ser temporal: probá de nuevo en unos minutos.',
      codigo: 'IA_SATURADA',
    });
  }
  if (msg.includes('RESOURCE_EXHAUSTED') || msg.includes('"code":429')) {
    // Google informa qué límite se alcanzó: por minuto o por día.
    if (/PerDay/i.test(msg)) {
      return res.status(429).json({ error: 'Se agotó la cuota diaria gratuita de la IA. Se renueva todos los días a las 5 de la mañana (hora de Argentina).', codigo: 'IA_CUOTA_DIA' });
    }
    if (/PerMinute/i.test(msg)) {
      return res.status(429).json({ error: 'Se alcanzó el límite de consultas por minuto de la IA. Esperá un minuto y probá de nuevo.', codigo: 'IA_CUOTA_MINUTO' });
    }
    return res.status(429).json({ error: 'Se alcanzó el límite de la IA. Esperá un minuto y probá de nuevo; si sigue fallando, se agotó la cuota del día y se renueva a la madrugada.', codigo: 'IA_CUOTA' });
  }
  if (msg.includes('NOT_FOUND') || msg.includes('"code":404')) {
    return res.status(502).json({ error: 'El modelo de IA configurado no existe o fue dado de baja. Revisá la variable GEMINI_MODEL.' });
  }
  res.status(500).json({ error: mensajeGenerico });
}

// Arma la casilla "Referencia del proveedor": el nombre del artículo y, solo si existe, el código.
// El código se descarta si no aparece tal cual en el material del proveedor (la IA no puede inventarlo).
function armarReferenciaProveedor(datos, fuente) {
  const nombre = String(datos.nombre_proveedor || '').trim();
  let codigo = String(datos.codigo_proveedor || '').trim();
  const normal = t => String(t).toLowerCase().replace(/\s+/g, '');
  if (codigo && !normal(fuente).includes(normal(codigo))) codigo = '';
  if (codigo && nombre && normal(nombre).includes(normal(codigo))) codigo = '';
  delete datos.nombre_proveedor;
  delete datos.codigo_proveedor;
  return [nombre, codigo].filter(Boolean).join(' · ');
}

const DESTINATARIOS_VALIDOS = ['colaborador', 'cliente', 'directivo'];
const OCASIONES_VALIDAS = ['onboarding', 'capacitacion', 'reconocimiento', 'evento', 'fechas'];

// Deja solo valores permitidos en destinatarios y ocasiones, y convierte la marca en su id del catálogo.
function normalizarSugerencias(datos, marcas) {
  const limpiarLista = (valor, validos) => {
    const lista = Array.isArray(valor) ? valor : String(valor || '').split(',');
    const salida = [];
    for (const v of lista) {
      let s = sinAcentos(v);
      if (s === 'eventos') s = 'evento';
      if (s === 'fechas especiales') s = 'fechas';
      if (s === 'colaboradores') s = 'colaborador';
      if (s === 'clientes') s = 'cliente';
      if (s === 'directivos') s = 'directivo';
      if (validos.includes(s) && !salida.includes(s)) salida.push(s);
    }
    return salida;
  };
  datos.destinatarios = limpiarLista(datos.destinatarios, DESTINATARIOS_VALIDOS);
  datos.ocasiones = limpiarLista(datos.ocasiones, OCASIONES_VALIDAS);
  const buscada = sinAcentos(datos.marca);
  const marca = buscada ? marcas.find(m => sinAcentos(m.nombre) === buscada) : null;
  datos.marca = marca ? marca.nombre : '';
  datos.marca_id = marca ? marca.id : null;
}

function sinAcentos(texto) {
  return String(texto ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
}

// Devuelve un ID válido de CATEGORIAS, o '' si el valor no corresponde a ninguna.
// Acepta el ID, el nombre (con o sin mayúsculas o acentos) o un texto que contenga el ID.
function normalizarCategoria(valor) {
  const v = sinAcentos(valor);
  if (!v) return '';
  for (const [id, nombre] of Object.entries(CATEGORIAS)) {
    if (v === id || v === sinAcentos(nombre)) return id;
  }
  const palabras = v.split(/[^a-z_]+/);
  return CATEGORIA_IDS.find(id => palabras.includes(id)) || '';
}

// Devuelve el nombre exacto de la subcategoría si pertenece a la categoría, o ''.
function normalizarSubcategoria(categoria, valor) {
  const v = sinAcentos(valor);
  if (!v) return '';
  return (SUBCATEGORIAS[categoria] || []).find(s => sinAcentos(s) === v) || '';
}

// Segundo intento: la IA solo puede responder con uno de los ID de la lista.
const ESQUEMA_CATEGORIA = {
  type: Type.OBJECT,
  properties: {
    categoria:    { type: Type.STRING, enum: CATEGORIA_IDS },
    subcategoria: { type: Type.STRING },
  },
  required: ['categoria', 'subcategoria'],
};

// Deja en datos.categoria y datos.subcategoria valores válidos, o cadena vacía.
// Si la respuesta de la IA no trae una categoría válida, hace un segundo intento
// con una respuesta restringida a los ID de la lista. Si también falla, queda
// vacía y el admin avisa para que se elija a mano.
async function resolverCategoria(ai, datos, partesExtra = []) {
  let categoria = normalizarCategoria(datos.categoria);
  let subcategoria = normalizarSubcategoria(categoria, datos.subcategoria);
  if (!categoria) {
    try {
      const prompt = `Elegí la categoría y la subcategoría que corresponden a este producto promocional corporativo argentino.

Producto: ${datos.nombre || '(sin nombre)'}
${datos.material ? `Material: ${datos.material}\n` : ''}${datos.descripcion ? `Descripción: ${String(datos.descripcion).slice(0, 1500)}\n` : ''}
Categorías disponibles:
${CATEGORIA_LISTA}

Respondé con un JSON con "categoria" (solo el ID) y "subcategoria" (nombre exacto de la lista, o cadena vacía si ninguna aplica).`;
      const response = await generarConReintento(ai, {
        model: MODELO_IA,
        contents: partesExtra.length ? [...partesExtra, { text: prompt }] : prompt,
        config: { responseMimeType: 'application/json', responseSchema: ESQUEMA_CATEGORIA },
      });
      const json = JSON.parse(response.text);
      categoria = normalizarCategoria(json.categoria);
      subcategoria = normalizarSubcategoria(categoria, json.subcategoria);
    } catch (err) {
      console.error('Error IA categoría (segundo intento):', err.message);
    }
  }
  datos.categoria = categoria;
  datos.subcategoria = subcategoria;
}

router.post('/adaptar', requireAdmin, async (req, res) => {
  let { texto, url, textoManual } = req.body;

  let textoScraped = '';
  let errorScraping = '';
  if (url) {
    try {
      textoScraped = await fetchTextoDesdeURL(url);
    } catch (err) {
      errorScraping = err.message;
      console.error('Error al scrapear URL:', err.message);
    }
  }

  const partes = [];
  if (textoManual?.trim()) partes.push(`## Texto pegado por el usuario (prioritario)\n${textoManual.trim()}`);
  if (textoScraped)        partes.push(`## Contenido de la página del proveedor\n${textoScraped}`);
  if (texto?.trim() && !textoScraped && !textoManual) partes.push(texto.trim());

  const contenidoFuente = partes.join('\n\n---\n\n');
  if (!contenidoFuente) {
    if (errorScraping) {
      return res.status(422).json({ error: `No se pudo leer la página del proveedor (${errorScraping}). Pegá el texto de la descripción en el campo de texto y probá de nuevo.` });
    }
    if (url) {
      return res.status(422).json({ error: 'La página del proveedor no devolvió texto legible (puede cargar el contenido con JavaScript). Pegá el texto de la descripción en el campo de texto y probá de nuevo.' });
    }
    return res.status(400).json({ error: 'Enviá texto o URL del producto' });
  }

  const fuenteLabel = [
    textoManual?.trim() ? 'texto pegado manualmente' : null,
    textoScraped        ? `página web: ${url}`        : null,
    texto?.trim() && !textoScraped && !textoManual ? 'texto' : null,
  ].filter(Boolean).join(' + ') || 'texto';

  // Marcas cargadas en el catálogo: la IA solo puede elegir una de estas.
  let marcas = [];
  try { marcas = await db.getMarcas(); } catch (err) { console.error('No se pudieron leer las marcas:', err.message); }
  const listaMarcas = marcas.map(m => m.nombre).filter(Boolean).join(', ');

  const prompt = `Sos el asistente de contenido de PromoPlanet, una empresa argentina de productos promocionales corporativos.

Tu tarea es analizar información de un producto de proveedor y adaptarla al estilo editorial de PromoPlanet.

## Quién lee la descripción

La lee un posible cliente: una empresa (áreas de RR. HH., Marketing o compras) que busca un producto promocional para regalar con su marca impresa.
Todos los productos de PromoPlanet se compran con ese fin: que la marca del cliente quede presente y asociada a un momento o a un ámbito agradable de la vida de quien recibe el regalo (por ejemplo, un parlante se asocia con un momento de música y descanso).

Al elegir qué datos destacar y qué usos mencionar, pensá qué le resulta atractivo a ese comprador para ese fin:
- que el producto se use seguido y quede a la vista en la vida cotidiana de quien lo recibe;
- que sea útil o agradable en momentos y ámbitos concretos (casa, escritorio, oficina, viaje, aire libre, bienestar);
- que tenga una presentación cuidada, si el proveedor la informa;
- que tenga atributos ecológicos, si los hay.

Esta perspectiva guía qué información se prioriza y cómo se redacta la oración final de usos.
No cambia el tono: la redacción sigue siendo objetiva y descriptiva, en tercera persona, sin dirigirse al lector, sin decir "tu marca", "tu logo" ni "tu empresa", sin mencionar la impresión o personalización del producto y sin las fórmulas prohibidas más abajo.

## Cómo lograr una descripción atractiva sin adjetivos

El atractivo sale de lo concreto, no de los adjetivos: rasgos de construcción precisos, datos técnicos y usos específicos.
El lector ya sabe qué es un cuaderno, una botella o un llavero. La descripción tiene que contarle lo que NO sabe con solo leer el nombre del producto: cómo está hecho, qué formato tiene, qué lleva, cómo se arma, qué lo distingue.
Prueba obligatoria para cada oración: "¿esto le dice algo al lector que no sabría ya por el nombre del producto?". Si la respuesta es no, reescribila con un dato concreto del proveedor o eliminala.
Es preferible una descripción de dos oraciones con datos reales que una de cuatro con obviedades.

## Ejemplos de estilo PromoPlanet

Estos seis ejemplos definen el estilo. Imitá su registro, su orden y su nivel de detalle. No imites su contenido.
Fijate que el largo depende de la cantidad de información que hay: un producto simple lleva pocas oraciones y uno técnico o con varios componentes lleva más.

Cargador inalámbrico de bambú y RPET:
El cargador inalámbrico tiene base de bambú, un material renovable, y detalles en RPET.
Es compatible con carga inalámbrica QI y entrega hasta 10 W a smartphones.
La superficie de carga lleva un aro de silicona antideslizante y una luz LED indica que la carga está en curso.
Incluye cable USB a USB-C de 1,2 m.
Se presenta en una caja de cartón reciclado.

Es ideal para cargar el celular en el escritorio o en la mesa de luz, y para kits de onboarding.

Libreta A6 de tapa dura:
La libreta tiene tapa dura, formato A6 y 80 hojas rayadas de papel reciclado.
Incluye banda elástica de cierre, señalador de tela al tono y bolsillo interior para notas sueltas.

Apropiada para tomar notas en reuniones y capacitaciones, y para kits de bienvenida.

Botella térmica deportiva:
La botella es de acero inoxidable de doble pared, con capacidad de 550 ml.
Mantiene frío hasta 24 horas y calor hasta 12.
La tapa cuenta con pico reforzado y sistema antiderrame, y la base es antideslizante.
Es libre de BPA y cuenta con aval del I.N.A.L.
Es apta para bebidas frías y calientes, y se lava a mano.

Recomendada para el uso diario en la oficina, el gimnasio o al aire libre, y para acciones de bienestar.

Mochila porta notebook:
La mochila está confeccionada en poliéster engomado impermeable.
Cuenta con compartimento acolchado para notebook de hasta 17 pulgadas y bolsillos de acceso rápido en el frente y los laterales.
Tiene correas ajustables con refuerzo en los hombros y una banda de sujeción para valija en la parte trasera.

Suele elegirse para el trayecto diario al trabajo y para viajes cortos, y como reconocimiento a equipos de liderazgo.

Llavero metálico redondo:
El llavero es de metal, de formato redondo.

Es apropiado para el uso diario en las llaves de casa, la oficina o el auto.

Cuaderno A5 de tapa blanda (datos del proveedor: formato A5, tapa blanda, 48 hojas lisas de 80 g, encuadernación cosida):
El cuaderno tiene formato A5, tapa blanda y encuadernación cosida.
Cuenta con 48 hojas lisas de papel de 80 g.

Apropiado para anotar los puntos de una reunión, armar listas de tareas o tomar apuntes en capacitaciones, y para kits de bienvenida.
(Error a evitar: empezar con "El cuaderno sirve para tomar notas y escribir", porque repite lo que ya dice el nombre del producto.)

## Información del proveedor (${fuenteLabel})
${contenidoFuente}

## DESTINATARIOS Y OCASIONES

Quien compra es una empresa: el área de Marketing, Compras o Recursos Humanos. Proponé para qué destinatarios y en qué ocasiones esa empresa usaría el producto. Son sugerencias que después se revisan a mano.

Destinatarios (valores permitidos: colaborador, cliente, directivo):
- colaborador y cliente son los más habituales: proponelos en casi todos los productos de uso cotidiano.
- directivo solo para productos caros, de marca reconocida, de materiales nobles o de presentación exclusiva (estuches, sets premium). Si el proveedor informa un precio, usalo como referencia: los productos baratos o de entrega masiva nunca llevan directivo.
- Un producto masivo de bajo costo (bolígrafo plástico, bolsa, llavero simple) va para cliente y colaborador.

Ocasiones (valores permitidos: onboarding, capacitacion, reconocimiento, evento, fechas). Elegí solo las que encajan de forma clara, normalmente entre una y tres:
- onboarding: kits de bienvenida para una persona que entra a la empresa. Productos para trabajar y del día a día: remeras, cuadernos, bolígrafos, botellas, jarros, auriculares, parlantes, cargadores, soportes para celular o para videollamadas, mochilas.
- capacitacion: productos que se usan durante una capacitación o como un regalo chico para quienes asisten: cuadernos, libretas, bolígrafos, jarros, vasos, botellas.
- reconocimiento: regalos para premiar o agradecer al personal. Productos de más valor o más personales: tecnología, sets, termos, botellas térmicas, mochilas, productos de marca.
- evento: productos masivos o típicos de eventos concretos: tote bags, bolsas ecológicas, bolígrafos, gorras, identificadores, cintas para credencial, portacredenciales, llaveros.
- fechas: campañas de fechas especiales (Navidad, Año Nuevo, Día de la Madre, Día del Padre, vuelta a clases). Productos para regalar: sets, kits, productos de cocina o de hogar, bienestar, drinkware, tecnología.
Control: para cada ocasión preguntate "¿la empresa compraría este producto para esa ocasión?". Si no es un sí claro, no la pongas.

## MARCA

Si en la información del proveedor figura la marca del producto (no la del proveedor ni la de la tienda), ya sea en el texto, en los datos estructurados o en los nombres de archivo de las imágenes, y coincide con una de esta lista, devolvé su nombre exactamente como está en la lista. Si no figura o no coincide con ninguna, devolvé cadena vacía. Nunca la deduzcas de la foto ni la inventes.
Marcas del catálogo: ${listaMarcas || '(no hay marcas cargadas)'}

## NOMBRE DEL PRODUCTO

Reglas de PromoPlanet para el nombre:
- Elegir un nombre comercial propio para cada producto.
- Relacionarlo con alguna característica distintiva: forma, material, función o uso.
- Evitar nombres del proveedor, códigos y denominaciones genéricas.

Para qué sirve: que el producto sea fácil de recordar y de ubicar en el catálogo, y que no se pueda encontrar en Google buscando el nombre que le puso el proveedor.

Cómo armarlo:
- Corto: tipo de producto + una palabra propia, y si sirve para ubicarlo, un dato clave. Entre 2 y 5 palabras.
- La palabra propia es un sustantivo en español, corto y fácil de pronunciar, que remite a la característica distintiva del producto (su forma, su material, su función o su uso). Nada de palabras en inglés, juegos de palabras ni nombres de personas.
- El dato clave es opcional y solo se usa si figura en la información del proveedor: capacidad (500 ml), formato (A5) o potencia (10 W). Nunca lo inventes.
- No puede coincidir ni parecerse al nombre del proveedor: no copies su palabra de fantasía, su modelo ni el orden de sus palabras. Sin código, sin marca del proveedor y sin colores.
- Nunca una frase descriptiva larga ("Botella de acero inoxidable con tapa a rosca y doble pared"), ni un nombre genérico que podría ser de cualquier producto ("Botella térmica", "Bolígrafo plástico").
- Solo la primera palabra y la palabra propia llevan mayúscula inicial.

Ejemplos (el motivo de la palabra propia va entre paréntesis y no forma parte del nombre):
"Botella térmica Glaciar 500 ml" (mantiene frío), "Libreta Corteza A5" (tapa de corcho), "Mochila Ruta" (para el trayecto diario), "Cargador Bambú 10 W" (base de bambú), "Llavero Órbita" (forma redonda), "Taza Fogón" (para bebidas calientes).

## DESCRIPCIÓN

La descripción describe el producto como objeto: qué es, de qué está hecho, qué
incluye, cómo funciona. No describe la operación comercial ni le vende nada al
lector.

### BLOQUE 1 — el producto

Largo: depende de la información que da el proveedor.
Un producto simple lleva de dos a tres oraciones.
Un producto con varias funciones, componentes o datos técnicos lleva de cuatro a seis oraciones.
Las oraciones pueden ser completas, de entre 15 y 30 palabras cuando hay contenido que las justifique.
No omitas datos relevantes del proveedor solo para acortar la descripción. Tampoco rellenes con frases vacías si no hay más datos.
Si el proveedor da pocos datos, la descripción es corta: dos oraciones con datos reales. No alargues con obviedades ni repitas con otras palabras lo que ya dice el nombre del producto.

Inicio: la primera oración empieza con artículo y el sustantivo del producto: "El cargador...", "La libreta...", "La botella...", "El llavero...".
Nunca empieces con "Este" ni "Esta", y no te dirijas al lector.

Orden: cada oración trata un solo tema, y los temas siguen este orden. Los que no tengan datos se omiten sin mencionarlos.
1. Qué es: el tipo de producto con sus rasgos distintivos (formato, tipo de tapa o encuadernación, capacidad, tecnología, cantidad de hojas). La función se explica solo cuando no es evidente por el nombre (un powerbank, un hub, un difusor, un organizador modular). Nunca se explica la función obvia de un producto cuyo nombre ya la dice (cuaderno, bolígrafo, botella, llavero, mochila, gorra, taza): prohibido "sirve para", "está pensado para" o "permite" seguidos de esa función obvia.
2. Funcionamiento y datos técnicos: compatibilidad, potencias, voltajes, capacidad, autonomía, conexión, certificaciones.
3. Diseño y construcción: material (con la aclaración eco si corresponde), componentes, sistemas de cierre, partes plegables, soportes, bolsillos, luces indicadoras u otros detalles físicos o funciones integradas al producto. En indumentaria, los talles disponibles también van en este tema (por ejemplo "Disponible en talles del S al XXL"); no tienen campo propio.
   Cuando un dato de construcción tiene una consecuencia directa y verificable, se puede nombrar en pocas palabras (por ejemplo, encuadernación cosida: "las hojas van cosidas al lomo"); nunca se suman cualidades que el proveedor no menciona.
4. Qué incluye: solo los elementos que acompañan al producto (cables, fundas, accesorios, repuestos). Una luz, un soporte o cualquier función integrada NO es parte de lo que incluye: va en el tema 3.

Datos numéricos: transcribilos completos y con el dispositivo o la parte a la que corresponden, por ejemplo "15 W para el teléfono, 3 W para el reloj y 2 W para los auriculares" o "entradas de 5 V/3 A, 9 V/2 A y 12 V/1,5 A".
No los resumas en rangos ni en promedios ("entre 5 W y 15 W") porque se pierde información.
Si un valor del proveedor es ambiguo o parece inconsistente, usá solo la parte clara y omití el resto.
Nombres de dispositivos o marcas que mencione el proveedor (por ejemplo Apple Watch) se conservan tal como figuran.
5. Presentación: la caja o el envase, solo si es destacable (ver más abajo).
No mezcles temas en una misma oración: una característica técnica no se junta con una de packaging, ni un accesorio con un dato de funcionamiento.
Respetá el orden de los temas de punta a punta: una vez que pasaste a un tema, no vuelvas a uno anterior (por ejemplo, un detalle de diseño como una base antideslizante va antes de "Incluye", nunca después).
No menciones colores de ningún elemento (ni de cables, cuerdas, tapas ni accesorios): los colores tienen campo propio.
Si un tema tiene pocos datos, se puede unir con el tema vecino siempre que sean del mismo orden (por ejemplo, funcionamiento con compatibilidad).

Presentación y packaging:
No es información de la operación comercial, así que se puede describir.
Se menciona únicamente cuando el proveedor indica una presentación concreta y destacable: una caja de regalo, un estuche, un material reciclado o reutilizable, un envase especial.
Va siempre en la última oración del bloque 1.
Si el proveedor no dice nada sobre el packaging, no lo menciones ni aclares que no hay datos: puede existir aunque no esté informado.
Nunca escribas frases como "no incluye packaging", "se entrega sin caja" ni "no se especifica".

Cada oración va en su propia línea, sin líneas en blanco entre ellas.

### BLOQUE 2 — usos reales del producto

Una sola oración de hasta 30 palabras, precedida de una línea en blanco.

Nombrá actividades y momentos concretos de quien recibe el producto (anotar los puntos de una reunión, armar listas de tareas, escuchar música mientras se cocina), no una enumeración de lugares sin acción ("en el escritorio, en la oficina o en casa").

Antes de escribirla, pensá cómo usa de verdad el producto la persona que lo recibe:
dónde lo usa (casa, oficina, escritorio, viaje, aire libre, gimnasio, cocina, auto),
en qué momentos y para qué. La oración tiene que describir esos usos reales,
deducidos de lo que el producto es y hace (su tipo, su tamaño, si es portátil,
si es de uso diario, si es para escribir, para llevar, para tomar, etc.).

Después, y solo si encaja de forma evidente con ese uso, se puede sumar un contexto
de entrega corporativa: kits de onboarding, kits de bienvenida, capacitaciones,
reconocimientos, fechas especiales, acciones de bienestar.
El uso real va primero. El contexto de entrega es opcional y nunca reemplaza al uso.

Control obligatorio: preguntate "¿una persona usaría o recibiría este producto en esa
situación?". Si la respuesta no es un sí claro, descartá ese contexto.
- Ferias y eventos: nombralos solo si el producto es algo que se usa o se lleva puesto
  en esas situaciones (por ejemplo credenciales, portacredenciales, gorras o bolsas).
  No los uses para productos de uso personal, doméstico o de escritorio.
  Ejemplo de error: decir que un parlante portátil es "para eventos y ferias".
  Ejemplo correcto para un parlante portátil: "Es apropiado para escuchar música en casa, llevarlo de una habitación a otra o usarlo al aire libre, y para kits de bienvenida y reconocimientos."
- No inventes usos que el producto no permite (un termo no es para cocinar, una libreta
  no es para cargar dispositivos).
- Nunca un valor abstracto de marca (profesionalismo, innovación, sustentabilidad,
  estilo de vida).

Alterná la construcción de una descripción a otra:
"Es ideal para...", "Apropiado para...", "Recomendado para...",
"Suele elegirse para...", "Se puede usar en...". No uses siempre la misma.

Si vienen los campos Ocasiones y Destinatarios, usalos como apoyo, pero siempre
verificándolos contra el producto con el control obligatorio de arriba. Si están
vacíos, deducí el uso a partir del tipo de producto.

Este bloque va siempre, después de una línea en blanco.
Omitilo únicamente si el producto es tan genérico que cualquier uso sería inventado.

### PROHIBIDO

1. Adjetivos valorativos: elegante, sofisticado, moderno, práctico, distintivo,
   versátil, exclusivo, premium, perfecto, innovador, funcional, consciente,
   responsable. Si el adjetivo no se puede verificar mirando el producto, no va.
   "Ideal" se admite únicamente en el bloque 2, seguido de un contexto concreto
   de entrega. Nunca en el bloque 1.

2. Fórmulas de cierre: "asociar tu marca con...", "el regalo corporativo ideal
   para...", "una excelente opción para...", "un estilo de vida...", "un toque
   de...", "en cada momento".

3. Información de la operación comercial: cantidad mínima, precio, rango de
   precio, plazos de entrega, técnicas de marcación o personalización y datos
   de packing logístico (medidas de la caja de embalaje, unidades por caja,
   peso de la caja). La presentación del producto (caja de regalo, estuche) no
   entra en esta prohibición: se rige por la regla de "Presentación y packaging". Tampoco
   de forma indirecta: nada de "artículo de entrega masiva", "opción accesible",
   "para grandes volúmenes". Esos datos tienen campos propios y cambian con el
   tiempo.

4. Colores. Tienen campo propio y no se repiten en el texto.
   Gramajes y medidas físicas: se pueden incluir en la descripción SOLO si el texto o link del proveedor los menciona explícitamente. Si la fuente no los da, omitirlos por completo — nunca inventarlos ni estimarlos. Un dato técnico omitido no daña; uno inventado sí.

5. Datos inventados: certificaciones, materiales, capacidades o funciones que no
   aparezcan en la información del proveedor.

6. Negrita, cursiva, viñetas, emojis, signo "¿" de apertura.

7. Español neutro o peninsular. Usá "talle" (no "talla"), "cuaderno anillado"
   (no "espiralado"), "entregas" (no "despachos"), "vos" (no "tú" ni "contigo").

8. Obviedades: decir lo que el nombre del producto ya dice ("el cuaderno sirve
   para tomar notas", "la botella sirve para tomar líquidos", "el llavero sirve
   para llevar llaves") o repetir una oración con otras palabras.

### MATERIALES ECO

Si el material incluye bambú, corcho, algodón orgánico, PET reciclado, RPET,
papel reciclado, trigo o PLA, identificalo con una aclaración de tres o cuatro
palabras dentro de la misma oración donde nombrás el material. Por ejemplo:
"base de bambú, un material renovable" o "cuerpo de PET reciclado".
No expliques por qué el material es renovable ni le dediques una oración aparte.
No uses etiquetas vacías: "consciente", "responsable", "amigable con el planeta".

Calibrá el alcance de la afirmación:
- Si el material eco es el cuerpo principal del producto, podés decir que el
  producto es de ese material.
- Si es un componente o un detalle (tapa, aplique, tapón, manija), atribuí la
  característica solo a esa parte. Nunca digas que el producto entero es
  ecológico o sustentable cuando el resto es plástico, símil cuero, poliéster
  o aluminio.

El mismo criterio vale para el badge "ecofriendly": no lo sugieras si lo eco es
apenas un detalle del producto.

Si el proveedor indica que la caja o el envase es reciclable, reciclado o
reutilizable, mencionalo en la oración de presentación, con esas mismas palabras
y sin ampliar la afirmación al producto.
Usá solo la característica que el proveedor menciona: si dice "reciclado", escribí
"reciclado" y no agregues "reutilizable", "renovable", "biodegradable" ni otra
cualidad que no figure en los datos. Vale para el packaging y para cualquier material.

Nunca menciones certificaciones (FSC, GRS, OEKO-TEX, GOTS) salvo que estén
explícitas en los datos del proveedor.

### FORMATO DE LA DESCRIPCIÓN

Cada oración del bloque 1 va en su propia línea, siguiendo el orden de temas indicado arriba.
Entre el bloque 1 y el bloque 2 va una línea en blanco.
Respetá esos saltos de línea en el valor del campo "descripcion".

## Reglas de formato de campos

### MEDIDAS
- Separador de dimensiones: el símbolo × (no la letra x), con un espacio a cada lado.
- Decimales con coma: 4,5 (nunca 4.5).
- Una sola unidad al final de la expresión, abreviada y con punto: cm. / mm. / m. Si el proveedor mezcla unidades, convertir todo a la más adecuada.
- No incluir la palabra "Medidas:" al inicio.
- Producto circular o cilíndrico: diámetro primero con el símbolo Ø, luego la otra medida. Ejemplo: Ø 4,5 × 23,4 cm. Sin aclaración entre paréntesis.
- Tres medidas: 14 × 2,5 × 2 cm. (largo × ancho × alto)
- Dos medidas no circulares: 14 × 2,5 cm. (largo × ancho) — la aclaración entre paréntesis indica las dimensiones que correspondan al producto, en el mismo orden que los números.
- Una sola medida: 23 cm. (largo) — o la dimensión que corresponda.
- Si el proveedor da medidas por variante o estado (abierto/cerrado, plegado/extendido): Abierto: 23 × 22 cm., Cerrado: 7 × 22 cm.
- Capacidad de drinkware: indicarla en ml con punto (473 ml.) además de las medidas físicas si están disponibles.

### COLORES
- Buscá los colores disponibles en todo el material del proveedor: el texto, los datos estructurados, las variantes y los textos de imágenes y opciones de la página. Incluí solo nombres de color reales de las variantes del producto, no colores de fotos de ambientación ni del logo de la página.
- Todos los colores en una sola línea, ordenados alfabéticamente, cada color con mayúscula inicial, separados por coma y espacio: Azul, Blanco, Gris, Naranja, Violeta.
- Sin conjunción "y" antes del último color.
- Punto al final de la lista (también si hay un solo color: Negro.).
- Usar nombres de color simples y consistentes; evitar nombres de fantasía del proveedor cuando exista un equivalente común.

## Tu respuesta debe ser un JSON válido con esta estructura exacta:
{
  "nombre": "Nombre propio para PromoPlanet según la sección NOMBRE DEL PRODUCTO",
  "nombre_proveedor": "Nombre del producto tal como figura en la información del proveedor, sin cambios, o cadena vacía si no figura",
  "codigo_proveedor": "Código de artículo SOLO si aparece escrito en la información del proveedor junto a una etiqueta como Código, Cód., Art., Artículo, Ref. o SKU. Copialo exacto. Si no aparece así, cadena vacía. Nunca lo inventes ni lo saques de la dirección web ni de números de precio, stock o medidas",
  "descripcion": "Ver la sección DESCRIPCIÓN de este prompt.",
  "material": "Material principal del producto",
  "medidas": "Medidas formateadas según las reglas de formato, o cadena vacía si no hay.",
  "colores": "Colores formateados según las reglas de formato, o cadena vacía si no hay.",
  "categoria": "ID de la categoría que corresponde, elegido de esta lista (solo el ID, sin el nombre ni paréntesis):\n${CATEGORIA_LISTA}",
  "subcategoria": "Nombre exacto de una subcategoría de la categoría elegida, o cadena vacía si ninguna aplica",
  "tecnicas": ["array", "con", "técnicas de personalización sugeridas de esta lista: laser, dtf, tampografia, bordado, sublimacion, hotstamping, serigrafia, dtf-textil"],
  "badges": ["array con las etiquetas que apliquen, solo de esta lista: tinta_azul, tinta_negra, ecofriendly, termico, premium, sale, kit, ninos, popular. Condiciones: tinta_azul y tinta_negra solo en productos de escritura y únicamente si el proveedor informa el color de la tinta; ecofriendly solo si lo eco es central en el producto; termico solo si el proveedor informa que mantiene la temperatura; kit solo si es un set de varias piezas; ninos solo si el proveedor indica que es para chicos; premium, sale y popular no se sugieren (no se deducen del producto). No inventes otras etiquetas ni uses sinónimos. Si ninguna aplica con claridad, devolvé un array vacío."],
  "rango": "economico, intermedio o premium según el perfil del producto",
  "destinatarios": ["array con los destinatarios que apliquen, según la sección DESTINATARIOS Y OCASIONES: colaborador, cliente, directivo"],
  "ocasiones": ["array con las ocasiones que apliquen, según la sección DESTINATARIOS Y OCASIONES: onboarding, capacitacion, reconocimiento, evento, fechas"],
  "marca": "Nombre exacto de la marca de la lista de la sección MARCA, o cadena vacía"
}

Respondé SOLO con el JSON, sin texto adicional antes ni después.`;

  try {
    const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
    const response = await generarConReintento(ai, {
      model: MODELO_IA,
      contents: prompt,
      config: { responseMimeType: 'application/json' },
    });
    const json = JSON.parse(response.text);
    json.referencia_proveedor = armarReferenciaProveedor(json, contenidoFuente);
    normalizarSugerencias(json, marcas);
    if (!json.marca_id) {
      const encontrada = buscarMarcaEnArchivos(contenidoFuente, marcas);
      if (encontrada) { json.marca = encontrada.nombre; json.marca_id = encontrada.id; }
    }
    await resolverCategoria(ai, json);
    res.json(json);
  } catch (err) {
    responderErrorIA(res, err, 'adaptar', 'No se pudo procesar con IA. Intentá de nuevo.');
  }
});

router.post('/analizar-fotos', requireAdmin, async (req, res) => {
  const { fotos, urlProveedor, textoManual } = req.body;
  if (!Array.isArray(fotos) || !fotos.length) {
    return res.status(400).json({ error: 'Se esperaba un array de fotos' });
  }

  const catList = CATEGORIA_LISTA;

  let textoScraped = '';
  if (urlProveedor) {
    try {
      textoScraped = await fetchTextoDesdeURL(urlProveedor);
    } catch { /* ignorar */ }
  }

  const contextoParts = [];
  if (textoManual?.trim()) contextoParts.push(`## Texto pegado por el usuario (prioritario)\n${textoManual.trim().slice(0, 2000)}`);
  if (textoScraped)        contextoParts.push(`## Contenido de la página del proveedor\n${textoScraped.slice(0, 3000)}`);
  const tieneContexto = contextoParts.length > 0;
  const contextoProveedor = tieneContexto
    ? `\n\n## Información del proveedor (prioritaria para el nombre y descripción)\n${contextoParts.join('\n\n---\n\n')}`
    : '';

  const prompt = `Analizá las imágenes de este producto promocional corporativo argentino${tieneContexto ? ' y la información del proveedor incluida abajo' : ''}.

${tieneContexto ? 'Priorizá el nombre y la descripción del proveedor sobre lo que muestra la imagen sola, ya que la imagen puede ser genérica o de catálogo.' : ''}

Respondé con un JSON:
{
  "nombre": "Nombre comercial propio para PromoPlanet, corto (2 a 5 palabras): tipo de producto + una palabra propia en español relacionada con una característica distintiva (forma, material, función o uso) + un dato clave opcional (por ejemplo 500 ml), solo si figura en la información del proveedor. Que no coincida ni se parezca al nombre del proveedor, sin códigos, sin marca, sin colores y sin denominaciones genéricas ni frases largas. Ejemplo: Botella térmica Glaciar 500 ml",
  "categoria": "ID de categoría de esta lista:\n${catList}",
  "subcategoria": "Nombre exacto de subcategoría de la lista de arriba, o cadena vacía si no aplica",
  "colores": "Colores del producto que se ven en las fotos (si hay varias variantes, todas), ordenados alfabéticamente, con mayúscula inicial, separados por coma y con punto final. Ejemplo: Azul, Blanco, Negro. Cadena vacía si no se distinguen"
}${contextoProveedor}

Respondé SOLO con el JSON, sin texto adicional.`;

  try {
    const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
    const partesFotos = fotos.slice(0, 4).map(f => ({ inlineData: { mimeType: f.mimeType, data: f.base64 } }));
    const response = await generarConReintento(ai, {
      model: MODELO_IA,
      contents: [
        ...partesFotos,
        { text: prompt },
      ],
      config: { responseMimeType: 'application/json' },
    });
    const json = JSON.parse(response.text);
    await resolverCategoria(ai, json, partesFotos);
    res.json(json);
  } catch (err) {
    responderErrorIA(res, err, 'analizar-fotos', 'No se pudo analizar con IA. Intentá de nuevo.');
  }
});

module.exports = router;
