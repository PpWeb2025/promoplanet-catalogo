const router = require('express').Router();
const { GoogleGenAI, Type } = require('@google/genai');
const { requireAdmin } = require('../middleware/auth');
const db = require('../db');
const { buscarRepetidos, palabrasUsadas, palabrasPropias } = require('../lib/nombresProducto');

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
    headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; PromoPlanetBot/1.0)',
      Accept: 'application/json',
      Origin: 'https://www.zecat.com',
      Referer: 'https://www.zecat.com/',
    },
    signal,
  });
  if (!res.ok) {
    console.warn(`Zecat API respondió ${res.status} para el producto ${m[1]}`);
    return null;
  }
  const g = (await res.json())?.generic_product;
  if (!g?.name) return null;
  const variantes = Array.isArray(g.products) ? g.products : [];
  const colores = [...new Set(variantes.flatMap(p => [1, 2, 3]
    .filter(i => /^color$/i.test(String(p[`attribute_description_${i}`] || '').trim()))
    .map(i => String(p[`element_description_${i}`] || '').trim())
  ).filter(Boolean))];
  // Precio más alto informado (el de menos unidades), por si la API trae escalas por cantidad.
  const precios = [g.price, ...variantes.map(p => p?.price)].map(Number).filter(v => v > 0);
  const precioMax = precios.length ? Math.max(...precios) : 0;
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
    precioMax > 0 ? `Precio unitario de referencia del proveedor: $ ${precioMax} (pesos argentinos, sin impuestos)` : '',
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

// El modelo de fotos del plan gratis admite 1.000 tokens de respuesta por minuto: sin tope,
// Groq reserva 2.048 y rechaza el pedido. La respuesta de fotos es un JSON corto.
const GROQ_MAX_RESPUESTA_FOTOS = 700;

async function pedirAGroq(params, modelo) {
  const { contenido, fotos } = armarMensajeGroq(params.contents);
  const cuerpo = {
    model: modelo,
    messages: [{ role: 'user', content: contenido }],
    temperature: 0.3,
  };
  if (fotos) cuerpo.max_completion_tokens = GROQ_MAX_RESPUESTA_FOTOS;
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

// ── Nombre propio en la primera oración ───────────────────────────────────────
// Regla de Gilda (21/12/2026): la descripción empieza con artículo + tipo + nuestro nombre
// propio ("El mug térmico Torre tiene..."), nunca con el nombre del proveedor.
// "Mug térmico Torre 600 ml" → "mug térmico Torre": sin capacidad ni medida al final y con
// el tipo en minúscula (el nombre propio conserva su mayúscula).
const MEDIDA_FINAL = /\s+(?:x\s*)?\d+(?:[.,]\d+)?\s*(?:ml|l|lt|lts|litros?|cc|w|mah|cm|mm|gb|oz|"|pulgadas?)\.?$/i;
function nombreParaOracion(nombre) {
  let n = String(nombre || '').trim();
  while (MEDIDA_FINAL.test(n)) n = n.replace(MEDIDA_FINAL, '').trim();
  return n ? n.charAt(0).toLowerCase() + n.slice(1) : '';
}

const normalComparar = t => sinAcentos(t).replace(/\s+/g, ' ');

// Garantiza la regla aunque la IA no la cumpla o el nombre haya cambiado después
// (por ejemplo, porque estaba repetido). Si no puede ubicar el tipo, deja la oración como está.
function ponerNombreEnDescripcion(descripcion, nombre, nombreAnterior, marcas) {
  const base = nombreParaOracion(nombre);
  if (!descripcion || !base) return descripcion;
  const lineas = String(descripcion).split('\n');
  let primera = lineas[0];

  // Si la IA escribió la oración con el nombre anterior, se reemplaza por el nuevo.
  const anterior = nombreParaOracion(nombreAnterior);
  if (anterior && normalComparar(anterior) !== normalComparar(base)) {
    const i = normalComparar(primera).indexOf(normalComparar(anterior));
    if (i >= 0) primera = primera.slice(0, i) + base + primera.slice(i + anterior.length);
  }

  if (!normalComparar(primera).includes(normalComparar(base))) {
    const art = primera.match(/^(El|La|Los|Las)\s+/);
    const propias = palabrasPropias(base, marcas);
    const palabras = base.split(/\s+/);
    const idx = palabras.findIndex(p => propias.includes(sinAcentos(p).replace(/[^a-z0-9&]/g, '')));
    const tipo = idx > 0 ? palabras.slice(0, idx).join(' ') : '';
    if (art && tipo) {
      const resto = primera.slice(art[0].length);
      const primeraPalabra = (resto.match(/^\S+/) || [''])[0];
      if (normalComparar(resto).startsWith(normalComparar(tipo) + ' ')) {
        primera = `${art[1]} ${base}${resto.slice(tipo.length)}`;
      } else if (normalComparar(primeraPalabra) === normalComparar(palabras[0])) {
        primera = `${art[1]} ${base}${resto.slice(primeraPalabra.length)}`;
      }
    }
  }
  lineas[0] = primera;
  return lineas.join('\n');
}

// Si el nombre que propuso la IA ya lo usa otro producto (la misma palabra propia, aunque
// cambie el tipo), le pide otro una vez con la lista de palabras que ya usa el catálogo.
// Si sigue repetido, deja el nombre y suma un aviso para el panel.
async function evitarNombreRepetido(ai, json, marcas, avisos) {
  if (!json || !json.nombre) return;
  let productos = [];
  try { productos = await db.getProductos(); } catch (err) {
    console.error('No se pudieron leer los productos para revisar el nombre:', err.message);
    return;
  }
  const producto = { nombre: json.nombre, marca_id: json.marca_id || null };
  let repetidos = buscarRepetidos(producto, productos, marcas);
  if (!repetidos.length) return;

  const usadas = palabrasUsadas(productos, marcas);
  const ejemplo = repetidos[0];
  const prompt = `El nombre "${json.nombre}" no sirve porque ya existe "${ejemplo.nombre}" en el catálogo${ejemplo.palabra ? ` (repite "${ejemplo.palabra}")` : ''}.
Proponé otro nombre con la misma estructura: tipo de producto + una palabra propia en español, fácil de recordar + el dato clave si el nombre lo tenía (500 ml, A5).${json.marca ? ` Si es de la marca ${json.marca}, conservá el nombre real del modelo y agregá solo lo que lo distinga (capacidad, tamaño o versión).` : ''}
La palabra propia no puede ser ninguna de estas, que ya usa el catálogo: ${usadas.join(', ')}.
Respondé solo con un JSON: {"nombre": "..."}`;

  try {
    const r = await generarConReintento(ai, {
      model: MODELO_IA,
      contents: prompt,
      config: { responseMimeType: 'application/json' },
    });
    const nuevo = String((JSON.parse(r.text) || {}).nombre || '').trim();
    if (nuevo) {
      const otra = buscarRepetidos({ ...producto, nombre: nuevo }, productos, marcas);
      if (!otra.length) { json.nombre = nuevo; return; }
      repetidos = otra;
      json.nombre = nuevo;
    }
  } catch (err) {
    console.warn('No se pudo pedir otro nombre a la IA:', err.message);
  }
  if (Array.isArray(avisos)) {
    const lista = repetidos.slice(0, 3).map(x => `${x.codigo} ${x.nombre}`).join(', ');
    avisos.push(`El nombre se parece a uno que ya está en el catálogo (${lista}): cambiá la palabra propia.`);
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
// Eventos solo para material de ferias y congresos: bolsas, escritura, gorras y remeras,
// llaveros y credenciales, vasos reutilizables, paraguas y bolsas de packaging.
const SUBCAT_EVENTO = {
  bolsos_mochilas: ['Tote bags y bolsas'],
  drinkware:       ['Vasos reutilizables'],
  escritura:       SUBCATEGORIAS.escritura,
  indumentaria:    ['Gorras', 'Remeras y chombas'],
  llaveros:        SUBCATEGORIAS.llaveros,
  outdoors:        ['Paraguas'],
  packaging:       ['Bolsas', 'Stickers'],
};
// Onboarding es el regalo para quien empieza a trabajar: no van mates, sets materos ni materas.
const SUBCAT_SIN_ONBOARDING = {
  bolsos_mochilas: ['Materas y bolsos materos'],
  drinkware:       ['Mates y accesorios'],
};
const MAX_OCASIONES = 3;

// Se llama después de resolver la categoría: saca "evento" si el producto no es material
// de eventos, saca "onboarding" de mates y materas y deja como máximo tres ocasiones, en el orden que propuso la IA.
function ajustarOcasiones(datos) {
  let lista = Array.isArray(datos.ocasiones) ? datos.ocasiones : [];
  const permitidas = SUBCAT_EVENTO[datos.categoria] || [];
  if (!permitidas.includes(datos.subcategoria)) lista = lista.filter(o => o !== 'evento');
  if ((SUBCAT_SIN_ONBOARDING[datos.categoria] || []).includes(datos.subcategoria)) {
    lista = lista.filter(o => o !== 'onboarding');
    if (!lista.length) lista = ['reconocimiento', 'fechas'];
  }
  if (lista.length > MAX_OCASIONES && lista.includes('evento')) {
    // Al recortar, Eventos se queda: es la ocasión más específica de este material.
    const otras = lista.filter(o => o !== 'evento').slice(0, MAX_OCASIONES - 1);
    lista = lista.filter(o => o === 'evento' || otras.includes(o));
  }
  datos.ocasiones = lista.slice(0, MAX_OCASIONES);
}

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

// ── Texto del proveedor ───────────────────────────────────────────────────────
// Lo que Gilda pega con Ctrl+A trae menús, productos relacionados (con sus precios) y el pie
// de la tienda. Se corta en "Productos relacionados" y parecidos, y se sacan líneas repetidas,
// así la IA no toma precios o colores de otros productos y el pedido entra en el límite de Groq.
const CORTE_RELACIONADOS = /^\s*(productos relacionados|productos similares|art[ií]culos relacionados|tambi[eé]n te (puede|podr[ií]a)n? interesar|te (puede|podr[ií]a) interesar|otros productos|m[aá]s productos|productos de [^\n]{2,40}|quienes vieron este producto[^\n]*|clientes que vieron[^\n]*|recomendados[^\n]*|[uú]ltimos productos vistos|productos vistos recientemente)\s*$/im;
const LIMITE_TEXTO_PEGADO = 9000;

function limpiarTextoPegado(texto) {
  let t = String(texto || '').replace(/\r/g, '').replace(/[ \t]+/g, ' ');
  const corte = t.search(CORTE_RELACIONADOS);
  if (corte > 200) t = t.slice(0, corte);
  const vistas = new Set();
  const lineas = [];
  for (const linea of t.split('\n')) {
    const l = linea.trim();
    if (!l) continue;
    const clave = l.toLowerCase();
    // Las líneas cortas repetidas son menús y botones; las largas se dejan una sola vez.
    if (vistas.has(clave)) continue;
    vistas.add(clave);
    lineas.push(l);
  }
  return lineas.join('\n').slice(0, LIMITE_TEXTO_PEGADO);
}

// Cuando Gilda pega el texto, de la página leída por el servidor alcanza con los datos que
// el texto pegado no trae: la ficha de Zecat (variantes y colores), datos estructurados,
// textos de las muestras de color y nombres de archivo de las fotos.
function datosClaveDePagina(textoPagina) {
  if (!textoPagina) return '';
  if (textoPagina.includes('catálogo de Zecat')) return textoPagina;
  const marcas = ['Datos estructurados de la página:', 'Textos de imágenes y opciones de la página', MARCA_ARCHIVOS];
  const desde = marcas.map(m => textoPagina.indexOf(m)).filter(i => i >= 0);
  return desde.length ? textoPagina.slice(Math.min(...desde)).slice(0, 3000) : '';
}

// ── Proveedores y precio guía ─────────────────────────────────────────────────
// El precio guía (campo en USD) es una referencia de costo para PromoPlanet, el cliente no lo ve.
// Reglas de Gilda: pesos ÷ 1.500; con el descuento que le corresponde; siempre redondeado hacia arriba.
const DOLAR_GUIA = Number(process.env.DOLAR_GUIA) || 1500;
const PROVEEDORES_PRECIO = [
  { id: 'zecat',    nombre: 'Zecat',    host: /zecat\.com/i,                      texto: /\bzecat\b/i },
  { id: 'maya',     nombre: 'Maya',     host: /mayapublicidad|industriasmaya/i,   texto: /maya publicidad|industrias maya/i, descuento: 30 },
  { id: 'stocksur', nombre: 'Stocksur', host: /stocksur/i,                        texto: /\bstocksur\b/i,                    descuento: 28 },
];

function detectarProveedor(url, texto) {
  let host = '';
  try { host = new URL(url).hostname; } catch { /* sin link */ }
  return PROVEEDORES_PRECIO.find(p => (host && p.host.test(host))) ||
    PROVEEDORES_PRECIO.find(p => p.texto.test(String(texto || '').slice(0, 4000))) || null;
}

const soloDigitos = t => String(t ?? '').replace(/\D/g, '');

// Convierte "29.063,99", "$ 29.063 99", "U$S 11,22" o "6.15" en número.
function leerNumeroPrecio(valor) {
  if (typeof valor === 'number') return valor;
  let t = String(valor ?? '').replace(/[^\d.,\s]/g, ' ').trim();
  const m = t.match(/^(\d{1,3}(?:\.\d{3})+|\d+)(?:[,\s](\d{1,2}))?/);
  if (m && /\./.test(m[1]) && m[1].split('.').every((g, i) => i === 0 || g.length === 3)) {
    return Number(m[1].replace(/\./g, '') + (m[2] ? '.' + m[2] : ''));
  }
  t = t.replace(/\s+/g, '');
  if (/,\d{1,2}$/.test(t)) t = t.replace(/\./g, '').replace(',', '.');
  else t = t.replace(/,/g, '');
  const n = Number(t);
  return Number.isFinite(n) ? n : NaN;
}

const formatoAR = (n, dec = 2) => n.toLocaleString('es-AR', { minimumFractionDigits: dec, maximumFractionDigits: dec });

// Calcula el precio guía en USD a partir del precio que la IA leyó del proveedor.
// Devuelve null si el precio no aparece escrito en el material (la IA no puede inventarlo).
function calcularPrecioGuia(precio, proveedor, fuente) {
  if (!precio || precio.valor == null || precio.valor === '') return null;
  const valor = leerNumeroPrecio(precio.valor);
  if (!(valor > 0)) return null;
  const digitosTexto = soloDigitos(precio.texto);
  const digitosFuente = soloDigitos(fuente);
  const entero = soloDigitos(String(Math.floor(valor)));
  if (!digitosTexto || !digitosFuente.includes(entero)) return null;

  let moneda = /usd|u\$s|us\$|d[oó]lar/i.test(`${precio.moneda} ${precio.texto}`) ? 'USD' : 'ARS';
  if (proveedor?.id === 'zecat') moneda = 'ARS';
  // Un precio de más de 1.000 "dólares" para un producto promocional es un precio en pesos.
  if (moneda === 'USD' && valor > 1000) moneda = 'ARS';

  const pasos = [];
  let usd = valor;
  if (moneda === 'ARS') {
    usd = valor / DOLAR_GUIA;
    pasos.push(`$ ${formatoAR(valor)} ÷ ${formatoAR(DOLAR_GUIA, 0)}`);
  } else {
    pasos.push(`USD ${formatoAR(valor)}`);
  }
  const yaConDescuento = precio.descuento_incluido === true || precio.descuento_incluido === 'true';
  if (proveedor?.descuento && !yaConDescuento) {
    usd = usd * (1 - proveedor.descuento / 100);
    pasos.push(`menos ${proveedor.descuento} % de descuento de ${proveedor.nombre}`);
  }
  const usdRedondeado = Math.round(usd * 10000) / 10000;
  const guia = Math.ceil(usdRedondeado);
  const cuenta = pasos.length === 1 && moneda === 'USD'
    ? pasos[0]
    : `${pasos.join(', ')} = USD ${formatoAR(usdRedondeado)}`;
  return { usd: guia, detalle: `${cuenta}, redondeado a ${guia}` };
}

// ── Colores ───────────────────────────────────────────────────────────────────
const CORRECCIONES_COLOR = { 'azúl': 'Azul', 'azul marino': 'Azul marino', 'gris claro': 'Gris claro', 'gris oscuro': 'Gris oscuro' };

function capitalizarColor(c) {
  const limpio = c.trim().replace(/\s+/g, ' ').replace(/[.]+$/, '');
  if (!limpio) return '';
  return limpio.split('-').map(parte => {
    const p = parte.trim().toLowerCase();
    const corregido = CORRECCIONES_COLOR[p] || p.replace(/^azúl/, 'azul');
    return corregido.charAt(0).toUpperCase() + corregido.slice(1);
  }).join('-');
}

// Deja los colores como los quiere Gilda: nombre simple, sin repetir, orden alfabético y punto final.
function formatearColores(valor) {
  const lista = (Array.isArray(valor) ? valor : String(valor || '').split(/[,;\n]|\s+y\s+/))
    .map(capitalizarColor).filter(Boolean);
  const unicos = [];
  const vistos = new Set();
  for (const c of lista) {
    const k = sinAcentos(c);
    if (!vistos.has(k)) { vistos.add(k); unicos.push(c); }
  }
  unicos.sort((a, b) => a.localeCompare(b, 'es', { sensitivity: 'base' }));
  return unicos.length ? `${unicos.join(', ')}.` : '';
}

// Colores que el servidor leyó directo de las variantes de Zecat (más confiables que la IA).
function coloresDeVariantes(fuente) {
  const m = String(fuente || '').match(/Colores disponibles \(variantes del proveedor\): ([^\n]+)/);
  if (!m) return '';
  // En Zecat cada variante dice "Color / Color tapa / Material": el primero es el del producto.
  return formatearColores(m[1].split(',').map(v => v.split('/')[0]));
}

// ── Descripción ───────────────────────────────────────────────────────────────
// Una oración por línea, sin líneas en blanco ni marcas, con el vocabulario de Buenos Aires.
function limpiarDescripcion(texto) {
  let t = String(texto || '').replace(/\r/g, '').replace(/\*\*|__/g, '').replace(/[¿¡]/g, '');
  if (!t.includes('\n')) {
    // Corta en el punto final de una oración (antes de una mayúscula), no en "I.N.A.L." ni en "aprox. 2".
    t = t.replace(/([a-záéíóúñ0-9)%"”]{2}[.!?])\s+(?=[A-ZÁÉÍÓÚÑ])/g, '$1\n');
  }
  return t.split('\n')
    .map(l => l.trim().replace(/^[-•·*]\s+/, ''))
    .filter(Boolean)
    .map(l => l
      .replace(/\b([Tt])allas\b/g, '$1alles').replace(/\b([Tt])alla\b/g, '$1alle')
      .replace(/\b([Ee])spiralad([oa]s?)\b/g, (_, e, fin) => `${e === 'E' ? 'A' : 'a'}nillad${fin}`)
      .replace(/\b([Dd])espachos\b/g, (_, d) => `${d === 'D' ? 'E' : 'e'}ntregas`)
      .replace(/\b([Dd])espacho\b/g, (_, d) => `${d === 'D' ? 'E' : 'e'}ntrega`)
      .replace(/\s*elegancia y funcionalidad/gi, ''))
    .join('\n');
}

// ── Etiquetas (badges) ────────────────────────────────────────────────────────
// La IA solo propone; el servidor deja cada etiqueta si los datos la respaldan.
const MATERIAL_ECO = /bamb[uú]|corcho|\br-?pet\b|reciclad|org[aá]nic|trigo|fibra de ma[ií]z|\bpla\b|yute|papel semilla|biodegradable|compostable/i;
const ES_TERMICO = /t[eé]rmic|doble pared|al vac[ií]o|aislante|mantiene[^.\n]{0,60}(fr[ií]|calient|temperatura)/i;
const ES_KIT = /\b(kit|set|juego)\b/i;

function validarBadges(datos, fuente) {
  const pedidas = new Set(Array.isArray(datos.badges) ? datos.badges : []);
  const material = String(datos.material || '');
  const texto = `${datos.nombre || ''}\n${datos.descripcion || ''}\n${material}`;
  const salida = [];
  if (pedidas.has('tinta_azul') && datos.categoria === 'escritura' && /tinta[^.\n]{0,15}azul/i.test(fuente)) salida.push('tinta_azul');
  if (pedidas.has('tinta_negra') && datos.categoria === 'escritura' && /tinta[^.\n]{0,15}negra/i.test(fuente)) salida.push('tinta_negra');
  // Ecológico solo si el material principal lo es: una caja kraft o "reciclable" no alcanzan.
  if (MATERIAL_ECO.test(material)) salida.push('ecofriendly');
  if (ES_TERMICO.test(texto) && ES_TERMICO.test(fuente)) salida.push('termico');
  if (pedidas.has('kit') && (ES_KIT.test(datos.nombre_proveedor_original || '') || ES_KIT.test(datos.nombre || ''))) salida.push('kit');
  if (pedidas.has('ninos') && /niñ[oa]s|infantil|chic[oa]s/i.test(fuente)) salida.push('ninos');
  datos.badges = salida;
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

  const pegado = limpiarTextoPegado(textoManual);
  // Si el texto pegado ya trae la ficha, de la página solo se suman los datos que no se copian.
  const dePagina = pegado.length >= 600 ? datosClaveDePagina(textoScraped) : textoScraped;

  const partes = [];
  if (pegado)    partes.push(`## Texto pegado por el usuario (prioritario)\n${pegado}`);
  if (dePagina)  partes.push(`## Datos leídos de la página del proveedor\n${dePagina}`);
  if (texto?.trim() && !textoScraped && !pegado) partes.push(limpiarTextoPegado(texto));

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

  const proveedor = detectarProveedor(url, contenidoFuente);
  const avisos = [];
  if (url && /zecat\.com/i.test(url) && !textoScraped.includes('catálogo de Zecat')) {
    avisos.push('No se pudieron leer las variantes de Zecat: revisá que estén todos los colores.');
  }

  // Marcas cargadas en el catálogo: la IA solo puede elegir una de estas.
  let marcas = [];
  try { marcas = await db.getMarcas(); } catch (err) { console.error('No se pudieron leer las marcas:', err.message); }
  const listaMarcas = marcas.map(m => m.nombre).filter(Boolean).join(', ');

  const reglaPrecio = proveedor?.id === 'zecat'
    ? 'Es de Zecat (precios en pesos): si muestra más de un precio para este producto, tomá el más alto (el más chico de abajo, el de menos unidades).'
    : proveedor?.descuento
      ? `Es de ${proveedor.nombre}: si muestra un precio de revendedor, neto o con descuento además del de lista, tomá ese y poné descuento_incluido en true. Si solo muestra el de lista, tomalo y poné false.`
      : 'Si muestra un precio de lista y otro con descuento, neto o de revendedor, tomá el que tiene el descuento y poné descuento_incluido en true.';

  const prompt = `Sos quien escribe las fichas de producto de PromoPlanet, empresa de Buenos Aires de productos promocionales y regalos corporativos. Con la información del proveedor armás la ficha para la web, en español rioplatense.

## Regla principal
Usá solo datos que estén escritos en la información del proveedor. Si un dato no figura (material, capacidad, medida, horas de temperatura, certificación, presentación, forma, resistencia al agua), no lo pongas ni lo deduzcas del nombre o de la foto. Ignorá menús, envíos, stock, formas de pago y textos de la tienda.

## Descripción
Objetiva y descriptiva, como un catálogo técnico, no un aviso.
- Cada oración en su propia línea, sin líneas en blanco, sin viñetas, negritas ni emojis.
- La primera oración empieza con artículo + tipo de producto + el nombre propio que elegiste en "nombre", sin la capacidad ni la medida: si el nombre es "Mug térmico Torre 600 ml", empieza "El mug térmico Torre tiene..."; si es "Botella Marea", "La botella Marea es...". Nunca con el nombre del proveedor, nunca con "Este" o "Esta".
- Una idea por oración, en este orden y salteando lo que no tenga datos: qué es y su material principal; capacidad, medidas y datos técnicos (potencia, autonomía, conexión, horas que mantiene la temperatura, hojas y gramaje, talles); diseño y partes (tapa, cierres, bolsillos, asas, ruedas); qué incluye; certificaciones (I.N.A.L., libre de BPA); presentación (caja de regalo, estuche, bolsa), solo si el proveedor la informa.
- De 3 a 6 oraciones según los datos: mejor 3 con datos reales que 6 con relleno. Números completos, con su unidad, tal como los da el proveedor.
- Opcional, una última oración de uso concreto, que empiece con "Es apropiado para", "Es ideal para" o "Se puede usar para": una actividad real (tomar notas en una reunión, llevar el almuerzo a la oficina) y, si encaja, kits de bienvenida, reconocimientos o fechas especiales. Omitila si sería obvia o inventada.
- Prohibido: adjetivos de venta (elegante, moderno, práctico, versátil, sofisticado, exclusivo, premium, perfecto, innovador, de alta calidad, resistente si el proveedor no lo dice); "elegancia y funcionalidad"; dirigirse al lector ("tu", "encontrarás", "te permite"); explicar lo obvio ("sirve para escribir", "permite reflejar la imagen"); precios, mínimos, stock, impresión, logo, caja de embalaje o unidades por caja; los colores (tienen su campo); "talla" (va "talle"), "espiralado" (va "anillado"), "despacho" (va "entrega").
- Ecológico: solo si el material principal lo es según el proveedor (bambú, corcho, RPET, algodón reciclado u orgánico, papel reciclado, fibra de trigo o de maíz, PLA). Se dice en pocas palabras dentro de la misma oración ("tapa de bambú, un material renovable") y solo de la parte que lo tiene. "Reciclable", "reutilizable" o una caja kraft no hacen ecológico al producto.

Ejemplos de estilo (imitá el tono y el orden, no el contenido):
El mate Ceibo tiene doble pared de acero inoxidable, con interior AISI 304 y exterior con acabado mate.
Tiene una capacidad de 300 ml.
Incluye una bombilla de acero inoxidable de 18 cm, desarmable para facilitar la limpieza.
Cuenta con la aprobación del I.N.A.L.
Se entrega en un estuche de cartulina kraft.

El cuaderno Korn tiene formato A5 y tapa de fibra de maíz, un material de origen vegetal.
Tiene 80 hojas rayadas de 80 g de papel 100 % reciclado.
Incluye cinta señaladora y elástico de cierre.
Es apropiado para tomar notas en reuniones y capacitaciones, y para kits de bienvenida.

El carry on Mou es una valija de cabina rígida de ABS y poliéster 210D, con capacidad de 34 litros.
Tiene ocho ruedas dobles con giro de 360° y un mango telescópico extensible hasta 48 cm.
El interior tiene dos compartimentos con cierre y elásticos ajustables.
Incluye un candado de combinación.

## Nombre
- Si la marca del producto (no la del proveedor ni la de la tienda) está en la lista de marcas, usá el nombre real del modelo con el tipo de producto delante: "Mochila Force 7", "Cuaderno Classic XL", "Carry on Mou 34 L".
- Si no: tipo de producto + una palabra propia en español, fácil de recordar, que remita a una característica (forma, material, uso) + un dato clave opcional que figure en la información (500 ml, A5, 10 W). Entre 2 y 5 palabras. Ejemplos de forma: "Botella térmica Glaciar 500 ml", "Silla plegable Playa", "Libreta Corteza A5" (esas palabras ya están usadas: no las repitas). Sin el nombre ni el modelo del proveedor, sin códigos, sin colores y sin marcas que no estén en la lista. Mayúscula solo en la primera palabra y en la palabra propia.
- La palabra propia no puede ser la de otro producto del catálogo, aunque sea de otro tipo (si ya existe "Botella térmica Cumbre", no va "Mug Cumbre").

## Marca
Solo si la información nombra la marca del producto y coincide con una de esta lista; devolvela exacta. Si no, cadena vacía. Nunca la deduzcas de la foto.
Marcas: ${listaMarcas || '(no hay marcas cargadas)'}

## Colores
Todos los colores en que el proveedor ofrece este producto: buscalos en variantes, opciones, tablas de stock, textos de imágenes y nombres de archivo, no solo en la foto principal ni en la descripción. Nombres simples con mayúscula inicial, en orden alfabético, separados por coma y con punto final ("Azul, Blanco, Negro."). Si el proveedor no informa colores, cadena vacía.

## Medidas
Separador × con espacios, decimales con coma, unidad abreviada con punto al final. Circular o cilíndrico: Ø 7 × 24 cm. Tres medidas: 14 × 2,5 × 2 cm. Dos: 14 × 2,5 cm. En drinkware sumá la capacidad: Ø 7 × 24 cm. 500 ml. Solo medidas del producto, nunca de la caja de embalaje.

## Precio
Copiá el precio unitario de este producto tal como figura (no de productos relacionados, no por caja o bulto, no el costo de impresión). Si hay precios por cantidad, el más alto (el de menos unidades). ${reglaPrecio} Si no hay precio, valor null.

## Etiquetas
Solo de esta lista y solo con respaldo en la información: tinta_azul o tinta_negra (bolígrafos cuya tinta informa el proveedor), ecofriendly (material principal ecológico), termico (mantiene la temperatura), kit (set de varias piezas distintas que se entregan juntas), ninos (indicado para chicos). Array vacío si ninguna aplica.

## Destinatarios y ocasiones
Destinatarios: colaborador y cliente en casi todo lo de uso cotidiano; directivo solo si es caro, de marca reconocida o de presentación premium.
Ocasiones (de una a tres): onboarding (regalo de bienvenida para quien empieza a trabajar en la empresa: cuadernos, bolígrafos, botellas, jarros, mochilas y tecnología de uso diario; nunca mates, bombillas, sets materos ni materas), capacitacion (cuadernos, bolígrafos, jarros), reconocimiento (productos de más valor o personales), evento (solo material para ferias y congresos: tote bags, gorras, remeras, bolígrafos, credenciales, llaveros, vasos reutilizables; nunca mugs, botellas, termos, cajas ni bolsos), fechas (Navidad, Día de la Madre o del Padre: sets, cocina, hogar, drinkware, tecnología).

## Información del proveedor
${contenidoFuente}

## Respondé solo con un JSON válido, sin texto antes ni después:
{
  "nombre": "",
  "nombre_proveedor": "nombre del producto tal como figura en la información, o cadena vacía",
  "codigo_proveedor": "código de artículo solo si aparece junto a Código, Cód., Art., Ref. o SKU, copiado exacto; si no, cadena vacía",
  "descripcion": "una oración por línea, separadas con \\n",
  "material": "material principal, corto",
  "medidas": "",
  "colores": "",
  "precio": { "valor": "número tal como figura o null", "moneda": "ARS o USD", "texto": "el precio copiado tal cual", "descuento_incluido": false },
  "categoria": "solo el ID, de esta lista:\\n${CATEGORIA_LISTA}",
  "subcategoria": "nombre exacto de una subcategoría de la categoría elegida, o cadena vacía",
  "tecnicas": ["de esta lista: laser, dtf, tampografia, bordado, sublimacion, hotstamping, serigrafia, dtf-textil"],
  "badges": [],
  "destinatarios": [],
  "ocasiones": [],
  "marca": ""
}`;

  try {
    const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
    const response = await generarConReintento(ai, {
      model: MODELO_IA,
      contents: prompt,
      config: { responseMimeType: 'application/json' },
    });
    const json = JSON.parse(response.text);
    json.nombre_proveedor_original = String(json.nombre_proveedor || '');
    json.referencia_proveedor = armarReferenciaProveedor(json, contenidoFuente);
    normalizarSugerencias(json, marcas);
    if (!json.marca_id) {
      const encontrada = buscarMarcaEnArchivos(contenidoFuente, marcas);
      if (encontrada) { json.marca = encontrada.nombre; json.marca_id = encontrada.id; }
    }
    const nombrePropuesto = json.nombre;
    await evitarNombreRepetido(ai, json, marcas, avisos);
    json.descripcion = ponerNombreEnDescripcion(limpiarDescripcion(json.descripcion), json.nombre, nombrePropuesto, marcas);
    json.colores = coloresDeVariantes(contenidoFuente) || formatearColores(json.colores);
    await resolverCategoria(ai, json);
    ajustarOcasiones(json);
    validarBadges(json, contenidoFuente);
    json.precio_guia = calcularPrecioGuia(json.precio, proveedor, contenidoFuente);
    if (json.precio && json.precio.valor != null && !json.precio_guia) {
      avisos.push('La IA no encontró un precio claro en el texto del proveedor: completá el precio guía a mano.');
    }
    delete json.precio;
    delete json.nombre_proveedor_original;
    delete json.rango; // el rango sale del precio guía en el panel
    json.avisos = avisos;
    json.ia = response.proveedor === 'groq' ? `Groq (${response.modelo})` : 'Gemini';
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

  // Con dos fotos, el modelo de fotos de Groq admite unos 7.000 tokens: el texto va recortado.
  const contextoParts = [];
  const pegado = limpiarTextoPegado(textoManual);
  if (pegado)       contextoParts.push(`## Texto pegado por el usuario (prioritario)\n${pegado.slice(0, 1500)}`);
  if (textoScraped) contextoParts.push(`## Contenido de la página del proveedor\n${(pegado ? datosClaveDePagina(textoScraped) : textoScraped).slice(0, 1200)}`);
  const tieneContexto = contextoParts.length > 0;
  const contextoProveedor = tieneContexto
    ? `\n\n## Información del proveedor (prioritaria para el nombre y descripción)\n${contextoParts.join('\n\n---\n\n')}`
    : '';

  const prompt = `Analizá las imágenes de este producto promocional corporativo argentino${tieneContexto ? ' y la información del proveedor incluida abajo' : ''}.

${tieneContexto ? 'Priorizá el nombre y la descripción del proveedor sobre lo que muestra la imagen sola, ya que la imagen puede ser genérica o de catálogo.' : ''}

Respondé con un JSON:
{
  "nombre": "Nombre comercial propio para PromoPlanet, corto (2 a 5 palabras): tipo de producto + una palabra propia en español relacionada con una característica distintiva (forma, material, función o uso) + un dato clave opcional (por ejemplo 500 ml), solo si figura en la información del proveedor. Que no coincida ni se parezca al nombre del proveedor ni a otro producto del catálogo, sin códigos, sin marca, sin colores y sin denominaciones genéricas ni frases largas. Ejemplo de forma (esa palabra ya está usada): Botella térmica Glaciar 500 ml",
  "categoria": "ID de categoría de esta lista:\n${catList}",
  "subcategoria": "Nombre exacto de subcategoría de la lista de arriba, o cadena vacía si no aplica",
  "colores": "Todos los colores en que se ofrece el producto: primero los que nombra la información del proveedor (variantes, opciones); si no nombra ninguno, los que se ven en las fotos. Orden alfabético, mayúscula inicial, separados por coma y con punto final. Ejemplo: Azul, Blanco, Negro. Cadena vacía si no se distinguen"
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
    json.colores = formatearColores(json.colores);
    await resolverCategoria(ai, json, partesFotos);
    let marcas = [];
    try { marcas = await db.getMarcas(); } catch (err) { console.error('No se pudieron leer las marcas:', err.message); }
    json.avisos = [];
    await evitarNombreRepetido(ai, json, marcas, json.avisos);
    res.json(json);
  } catch (err) {
    responderErrorIA(res, err, 'analizar-fotos', 'No se pudo analizar con IA. Intentá de nuevo.');
  }
});

// Funciones internas expuestas solo para las pruebas.
router._prueba = {
  limpiarTextoPegado, datosClaveDePagina, detectarProveedor, leerNumeroPrecio, calcularPrecioGuia,
  formatearColores, coloresDeVariantes, limpiarDescripcion, validarBadges,
  nombreParaOracion, ponerNombreEnDescripcion,
};

module.exports = router;
