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
  bolsos_mochilas: ['Bolsos','Maletines y portfolios','Materas y bolsos materos','Mochilas','Necessaires y accesorios','Tote bags y bolsas','Valijas y carry on'],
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
// GROQ_MODEL_2 es un segundo modelo de texto: el plan gratis limita los tokens por minuto
// de cada modelo por separado, así que cuando el primero llega al límite se prueba el segundo.
const GROQ_MODELO = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';
const GROQ_MODELO_2 = process.env.GROQ_MODEL_2 ?? 'openai/gpt-oss-20b';
const GROQ_MODELO_FOTOS = process.env.GROQ_VISION_MODEL ?? 'qwen/qwen3.8-27b';
// Modelo → momento hasta el que no conviene volver a pedirle (Groq informa cuánto esperar).
const _groqEnPausa = new Map();
// Groq cuenta unos 2.048 tokens por foto y el modelo de fotos admite 7.000 por minuto: con 2 fotos
// y el texto del proveedor el pedido entra; con 3 se pasa y Groq lo rechaza.
const GROQ_MAX_FOTOS = 2;
const GROQ_TOKENS_POR_FOTO = 2048;
// Límite de tokens por pedido del plan gratis (el de fotos es 7.000, el de texto 8.000).
const GROQ_LIMITE_FOTOS = 7000;
const GROQ_LIMITE_TEXTO = 8000;

// Estimación conservadora de tokens: en español, alrededor de 3 caracteres por token.
function estimarTokensGroq(contenido) {
  if (typeof contenido === 'string') return Math.ceil(contenido.length / 3);
  return contenido.reduce((total, parte) =>
    total + (parte.type === 'image_url' ? GROQ_TOKENS_POR_FOTO : Math.ceil(parte.text.length / 3)), 0);
}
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

// Si Groq responde 429, guarda cuánto pide esperar para no volver a gastar un pedido en ese modelo.
function pausarModeloGroq(modelo, detalle) {
  const m = /try again in (?:(\d+)m)?([\d.]+)s/i.exec(detalle);
  const segundos = m ? (Number(m[1] || 0) * 60 + Number(m[2])) : 60;
  _groqEnPausa.set(modelo, Date.now() + Math.ceil(segundos * 1000));
}

// Prueba los modelos de Groq en orden, salteando los que están en pausa por límite.
async function generarConGroq(params) {
  const { contenido, fotos } = armarMensajeGroq(params.contents);
  // Si el pedido no entra en el límite de Groq, se pasa directo a Gemini sin esperar el rechazo.
  const tokens = estimarTokensGroq(contenido);
  const limite = fotos ? GROQ_LIMITE_FOTOS : GROQ_LIMITE_TEXTO;
  if (tokens > limite) throw new Error(`Pedido demasiado grande para Groq (unos ${tokens} tokens, límite ${limite})`);
  const modelos = (fotos ? [GROQ_MODELO_FOTOS] : [GROQ_MODELO, GROQ_MODELO_2]).filter(Boolean);
  if (!modelos.length) throw new Error('Groq sin modelo de fotos configurado');
  const ahora = Date.now();
  const disponibles = modelos.filter(m => !(_groqEnPausa.get(m) > ahora));
  if (!disponibles.length) throw new Error(`Groq en pausa por límite (${modelos.join(', ')})`);
  let ultimoError;
  for (const modelo of disponibles) {
    try {
      return await pedirAGroq(params, modelo);
    } catch (err) {
      ultimoError = err;
      if (disponibles.length > 1) console.warn(`Groq ${modelo} falló:`, err.message);
    }
  }
  throw ultimoError;
}

async function pedirAGroq(params, modelo) {
  const { contenido } = armarMensajeGroq(params.contents);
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
      if (res.status === 429) pausarModeloGroq(modelo, detalle);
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

  const prompt = `Sos el asistente de contenido de PromoPlanet, empresa argentina de productos promocionales corporativos. Adaptá la información del proveedor al estilo de PromoPlanet.

## Para quién se escribe
Lee la descripción una empresa (RR. HH., Marketing o Compras) que busca un producto para regalar con su marca impresa, para que esa marca quede asociada a un momento agradable de quien lo recibe. Priorizá lo que le sirve a ese comprador: que el producto se use seguido y quede a la vista, que sirva en momentos concretos (casa, escritorio, oficina, viaje, aire libre, bienestar), la presentación cuidada y los atributos ecológicos, si el proveedor los informa.
El tono no cambia: objetivo y descriptivo, en tercera persona, sin dirigirse al lector, sin "tu marca", "tu logo" ni "tu empresa" y sin mencionar la impresión o personalización.
El atractivo sale de datos concretos, no de adjetivos. Cada oración tiene que contar algo que el lector no sabe con solo leer el nombre del producto; si no, reescribila con un dato del proveedor o eliminala. Mejor dos oraciones con datos reales que cuatro con obviedades.

## Ejemplos de estilo (imitá registro, orden y nivel de detalle, no el contenido; el largo depende de la información disponible)

Cargador inalámbrico de bambú y RPET:
El cargador inalámbrico tiene base de bambú, un material renovable, y detalles en RPET.
Es compatible con carga inalámbrica QI y entrega hasta 10 W a smartphones.
La superficie de carga lleva un aro de silicona antideslizante y una luz LED indica que la carga está en curso.
Incluye cable USB a USB-C de 1,2 m.
Se presenta en una caja de cartón reciclado.

Es ideal para cargar el celular en el escritorio o en la mesa de luz, y para kits de onboarding.

Botella térmica deportiva:
La botella es de acero inoxidable de doble pared, con capacidad de 550 ml.
Mantiene frío hasta 24 horas y calor hasta 12.
La tapa cuenta con pico reforzado y sistema antiderrame, y la base es antideslizante.
Es libre de BPA y cuenta con aval del I.N.A.L.

Recomendada para el uso diario en la oficina, el gimnasio o al aire libre, y para acciones de bienestar.

Llavero metálico redondo:
El llavero es de metal, de formato redondo.

Es apropiado para el uso diario en las llaves de casa, la oficina o el auto.

Cuaderno A5 (proveedor: A5, tapa blanda, 48 hojas lisas de 80 g, encuadernación cosida):
El cuaderno tiene formato A5, tapa blanda y encuadernación cosida.
Cuenta con 48 hojas lisas de papel de 80 g.

Apropiado para anotar los puntos de una reunión, armar listas de tareas o tomar apuntes en capacitaciones, y para kits de bienvenida.
(Error a evitar: "El cuaderno sirve para tomar notas y escribir", porque repite lo que dice el nombre.)

## Información del proveedor (${fuenteLabel})
${contenidoFuente}

## Destinatarios y ocasiones (sugerencias que después se revisan a mano)
Destinatarios (colaborador, cliente, directivo): colaborador y cliente en casi todos los productos de uso cotidiano. Directivo solo si el producto es caro, de marca reconocida, de materiales nobles o de presentación exclusiva (estuches, sets premium); si hay precio, usalo de referencia. Lo barato o masivo (bolígrafo plástico, bolsa, llavero simple) nunca lleva directivo.
Ocasiones (onboarding, capacitacion, reconocimiento, evento, fechas), normalmente de una a tres, solo si la empresa claramente lo compraría para eso:
- onboarding: kits de bienvenida, productos para trabajar y del día a día (remeras, cuadernos, bolígrafos, botellas, jarros, auriculares, parlantes, cargadores, soportes, mochilas).
- capacitacion: para usar en una capacitación o como regalo chico a quienes asisten (cuadernos, libretas, bolígrafos, jarros, vasos, botellas).
- reconocimiento: premiar o agradecer, productos de más valor o personales (tecnología, sets, termos, botellas térmicas, mochilas, productos de marca).
- evento: masivos o típicos de eventos (tote bags, bolsas ecológicas, bolígrafos, gorras, identificadores, cintas y portacredenciales, llaveros).
- fechas: Navidad, Año Nuevo, Día de la Madre o del Padre, vuelta a clases (sets, kits, cocina, hogar, bienestar, drinkware, tecnología).

## Marca
Si la información del proveedor (texto, datos estructurados o nombres de archivo de imágenes) nombra la marca del producto, no la del proveedor ni la de la tienda, y coincide con una de esta lista, devolvela exactamente como figura. Si no, cadena vacía. Nunca la deduzcas de la foto ni la inventes.
Marcas del catálogo: ${listaMarcas || '(no hay marcas cargadas)'}

## Nombre del producto
Reglas de PromoPlanet: elegir un nombre comercial propio para cada producto; relacionarlo con alguna característica distintiva (forma, material, función o uso); evitar nombres del proveedor, códigos y denominaciones genéricas. Así se recuerda fácil y no se encuentra en Google con el nombre del proveedor.
- Tipo de producto + una palabra propia + un dato clave opcional, entre 2 y 5 palabras.
- La palabra propia es un sustantivo en español, corto y fácil de pronunciar, que remite a la característica distintiva. Nada de inglés, juegos de palabras ni nombres de personas.
- El dato clave (500 ml, A5, 10 W) solo si figura en la información del proveedor.
- No puede parecerse al nombre del proveedor: no copies su palabra de fantasía, su modelo ni el orden de sus palabras. Sin código, sin marca y sin colores.
- Ni frase descriptiva larga ni nombre genérico ("Botella térmica", "Bolígrafo plástico").
- Mayúscula inicial solo en la primera palabra y en la palabra propia.
Ejemplos: "Botella térmica Glaciar 500 ml" (mantiene frío), "Libreta Corteza A5" (tapa de corcho), "Mochila Ruta" (trayecto diario), "Cargador Bambú 10 W", "Llavero Órbita" (redondo), "Taza Fogón" (bebidas calientes). Lo que está entre paréntesis no forma parte del nombre.

## Descripción
Describe el producto como objeto: qué es, de qué está hecho, qué incluye, cómo funciona.

Bloque 1, el producto: de dos a tres oraciones si es simple y de cuatro a seis si tiene varias funciones, componentes o datos técnicos (oraciones de 15 a 30 palabras cuando el contenido lo justifica). No omitas datos relevantes para acortar ni rellenes si faltan datos.
La primera oración empieza con artículo y el sustantivo ("El cargador...", "La libreta..."), nunca con "Este" o "Esta".
Cada oración trata un solo tema, en este orden, omitiendo los que no tienen datos y sin volver a un tema anterior:
1. Qué es: tipo de producto y rasgos distintivos (formato, tapa, encuadernación, capacidad, tecnología, cantidad de hojas). La función se explica solo si no es evidente por el nombre (powerbank, hub, difusor); nunca "sirve para", "está pensado para" o "permite" con la función obvia de un cuaderno, bolígrafo, botella, llavero, mochila, gorra o taza.
2. Funcionamiento y datos técnicos: compatibilidad, potencias, voltajes, capacidad, autonomía, conexión, certificaciones.
3. Diseño y construcción: material, componentes, cierres, partes plegables, soportes, bolsillos, luces y funciones integradas. En indumentaria, los talles van acá ("Disponible en talles del S al XXL"). Una consecuencia directa y verificable de un dato se puede nombrar en pocas palabras ("las hojas van cosidas al lomo"), sin sumar cualidades que el proveedor no menciona.
4. Qué incluye: solo lo que acompaña al producto (cables, fundas, accesorios, repuestos), no las funciones integradas.
5. Presentación: última oración, solo si el proveedor informa una presentación destacable (caja de regalo, estuche, envase especial, material reciclado o reutilizable). Si no la informa, no la menciones ni digas "sin caja" o "no se especifica".
Se pueden unir dos temas vecinos con pocos datos (funcionamiento con compatibilidad), pero no mezclar temas distintos en una oración.
Datos numéricos completos y con la parte a la que corresponden ("15 W para el teléfono, 3 W para el reloj"), nunca resumidos en rangos o promedios. Si un valor es ambiguo, usá solo la parte clara. Los nombres de dispositivos o marcas que cita el proveedor (Apple Watch) se conservan.
Gramajes y medidas solo si el proveedor los da explícitamente; nunca los estimes.

Bloque 2, usos reales: después de una línea en blanco, una sola oración de hasta 30 palabras con actividades y momentos concretos de quien recibe el producto (anotar los puntos de una reunión, escuchar música mientras se cocina), deducidos de lo que el producto es y hace, no una lista de lugares sin acción. Después, solo si encaja de forma evidente, un contexto corporativo (kits de onboarding o de bienvenida, capacitaciones, reconocimientos, fechas especiales, acciones de bienestar). Preguntate si una persona de verdad lo usaría o recibiría en esa situación. Ferias y eventos solo para lo que se usa o se lleva puesto ahí (credenciales, gorras, bolsas), nunca para productos personales, domésticos o de escritorio (un parlante portátil no es "para eventos y ferias"). Sin usos imposibles ni valores abstractos (profesionalismo, innovación, estilo de vida). Alterná el comienzo: "Es ideal para...", "Apropiado para...", "Recomendado para...", "Suele elegirse para...", "Se puede usar en...". Omitilo solo si cualquier uso sería inventado.

Prohibido:
- Adjetivos valorativos (elegante, sofisticado, moderno, práctico, distintivo, versátil, exclusivo, premium, perfecto, innovador, funcional, consciente, responsable). "Ideal" solo en el bloque 2.
- Fórmulas de cierre ("asociar tu marca con...", "el regalo corporativo ideal", "una excelente opción", "un toque de", "en cada momento").
- Datos de la operación comercial, aunque sea de forma indirecta: mínimo, precio, plazos, técnicas de personalización, packing logístico (caja de embalaje, unidades o peso por caja), "entrega masiva", "opción accesible", "grandes volúmenes".
- Colores de cualquier elemento: tienen campo propio.
- Datos inventados: certificaciones (FSC, GRS, OEKO-TEX, GOTS), materiales, capacidades o funciones que no figuren en la información del proveedor.
- Negrita, cursiva, viñetas, emojis y "¿" de apertura.
- Español neutro o peninsular: "talle" (no "talla"), "cuaderno anillado" (no "espiralado"), "entregas" (no "despachos"), "vos" (no "tú" ni "contigo").
- Obviedades o repetir una oración con otras palabras.

Materiales eco (bambú, corcho, algodón orgánico, PET reciclado, RPET, papel reciclado, trigo, PLA): aclaralo en tres o cuatro palabras en la misma oración ("base de bambú, un material renovable"), sin explicarlo ni dedicarle otra oración y sin etiquetas vacías ("amigable con el planeta"). Si es solo una parte (tapa, aplique, manija), atribuíselo a esa parte y no digas que el producto es ecológico. El badge ecofriendly sigue el mismo criterio. Usá solo la cualidad que dice el proveedor: si dice "reciclado", no agregues "reutilizable", "renovable" ni "biodegradable", tampoco en el packaging.

Formato: cada oración del bloque 1 en su propia línea, sin líneas en blanco entre ellas; una línea en blanco antes del bloque 2. Respetá esos saltos en el campo "descripcion".

## Formato de campos
Medidas: separador × con espacios, decimales con coma, una sola unidad abreviada con punto al final (cm. / mm. / m.), sin "Medidas:". Circular o cilíndrico: Ø 4,5 × 23,4 cm. Tres medidas: 14 × 2,5 × 2 cm. (largo × ancho × alto). Dos medidas: 14 × 2,5 cm. (largo × ancho), con las dimensiones que correspondan. Una: 23 cm. (largo). Por estado: Abierto: 23 × 22 cm., Cerrado: 7 × 22 cm. En drinkware sumá la capacidad en ml con punto (473 ml.). Si el proveedor mezcla unidades, convertí a la más adecuada.
Colores: buscalos en todo el material del proveedor (texto, datos estructurados, variantes, textos de imágenes y opciones), solo colores reales de variantes, no de fotos de ambientación ni del logo. En una línea, en orden alfabético, con mayúscula inicial, separados por coma, sin "y" y con punto final (Azul, Blanco, Gris. o Negro.). Nombres simples en lugar de nombres de fantasía.

## Respondé solo con un JSON válido con esta estructura exacta, sin texto antes ni después:
{
  "nombre": "Nombre propio según la sección Nombre del producto",
  "nombre_proveedor": "Nombre del producto tal como figura en la información del proveedor, o cadena vacía",
  "codigo_proveedor": "Código de artículo SOLO si aparece escrito junto a una etiqueta como Código, Cód., Art., Artículo, Ref. o SKU, copiado exacto. Si no, cadena vacía. Nunca lo inventes ni lo saques de la dirección web, del precio, del stock o de las medidas",
  "descripcion": "Según la sección Descripción",
  "material": "Material principal",
  "medidas": "Según Formato de campos, o cadena vacía",
  "colores": "Según Formato de campos, o cadena vacía",
  "categoria": "Solo el ID, de esta lista:\n${CATEGORIA_LISTA}",
  "subcategoria": "Nombre exacto de una subcategoría de la categoría elegida, o cadena vacía",
  "tecnicas": ["técnicas sugeridas de esta lista: laser, dtf, tampografia, bordado, sublimacion, hotstamping, serigrafia, dtf-textil"],
  "badges": ["solo de esta lista: tinta_azul y tinta_negra (escritura, si el proveedor informa el color de tinta), ecofriendly (si lo eco es central), termico (si el proveedor informa que mantiene la temperatura), kit (set de varias piezas), ninos (si el proveedor indica que es para chicos). Nunca premium, sale ni popular. Array vacío si ninguna aplica con claridad"],
  "rango": "economico, intermedio o premium según el perfil del producto",
  "destinatarios": ["colaborador, cliente o directivo, según Destinatarios y ocasiones"],
  "ocasiones": ["onboarding, capacitacion, reconocimiento, evento o fechas, según Destinatarios y ocasiones"],
  "marca": "Nombre exacto de la lista de Marca, o cadena vacía"
}`;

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
