require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });

const express = require('express');
const session = require('express-session');
const compression = require('compression');
const path = require('path');
const fs = require('fs');
const { initDb, getClient, getProductos, getProductoByCodigo, getMarcaById, getMarcas } = require('./db');
const { SesionesTurso } = require('./lib/sesionesTurso');

// Las etiquetas para compartir y los datos de la empresa de la portada van entre marcas en index.html.
// Las fichas y las landings ponen las suyas, así que se quitan las de la portada para no duplicarlas.
const OG_HOME_RE = /<!-- OG HOME -->[\s\S]*?<!-- \/OG HOME -->\n?/;
function sinOgHome(html) {
  return html.replace(OG_HOME_RE, '');
}
const { LANDINGS } = require('./categorias');

// Mapa de redirecciones 301 para slugs del sitio anterior.
// Agregar entradas según aparezcan en Search Console.
const REDIRECTS_301 = {
  '/home':                    '/',
  // Duplicados de rutas limpias
  '/index.html':              '/',
  '/clientes.html':           '/clientes',
  // Slugs viejos de Wix (formato -gNNN / prefijo /es-ar/)
  '/jarro-termico-g141':      '/categoria/drinkware',
  '/botella-g420':            '/categoria/drinkware',
  '/es-ar/posavasos-g210r':   '/categoria/drinkware',
  '/mochila-g724':            '/categoria/bolsos-y-mochilas',
  '/bolsa-g552':              '/categoria/bolsos-y-mochilas',
  '/cooler-g376':             '/categoria/outdoors-y-fitness',
  '/cooler-g103':             '/categoria/outdoors-y-fitness',
  // Slugs viejos detectados en Search Console (septiembre 2026)
  '/mochila-porta-notebook-17-g1382': '/categoria/bolsos-y-mochilas',
  '/es-ar/mochila-g1597':             '/categoria/bolsos-y-mochilas',
  '/mochila-urbana-g35':              '/categoria/bolsos-y-mochilas',
  '/bolsa-tote-de-lona-g32':          '/categoria/bolsos-y-mochilas',
  '/botella-800ml-g460':              '/categoria/drinkware',
  '/cooler-g1568':                    '/categoria/outdoors-y-fitness',
  '/catalogo/necessaire-g1605':       '/categoria/bolsos-y-mochilas',
  // Slugs de categoría viejos
  '/outdoor':                 '/categoria/outdoors-y-fitness',
  '/oficina':                 '/categoria/escritorio-y-oficina',
  '/llaveros':                '/categoria/llaveros-y-accesorios',
  // Producto dado de baja
  '/producto/PP-464':         '/',
  // Rutas de colección sin slug
  '/categoria':               '/',
  '/ocasion':                 '/',
  '/marca':                   '/',
  // Misc
  '/producto/PP-435':         '/',
  '/producto/PP-419':         '/',
  '/producto/PP-437':         '/',
  '/producto/PP-463':         '/',
  '/catalogo':                '/',
  // Detectados en Cloudflare (octubre 2026)
  '/producto/PP424':          '/',
  '/producto/PP165':          '/',
  '/producto/PP077':          '/',
  '/producto/PP367':          '/',
  '/producto/PP125':          '/',
  '/producto/PP-436':         '/',
  '/producto/PP-462':         '/',
  '/product/350540/cuaderno-bioy': '/categoria/escritorio-y-oficina',
  // Carpeta de logos sin archivo: Google la tomaba como URL desde el JS de index.html y clientes.html (noviembre 2026)
  '/logos-clientes':          '/clientes',
  // Direcciones viejas detectadas en Search Console (diciembre 2026)
  '/quienes-somos':           '/',
  '/eco-choice-eco-bolsas':   '/categoria/bolsos-y-mochilas',
  '/boligrafo-parker-im':     '/marca/parker',
  '/outdoor-parrilla':        '/categoria/outdoors-y-fitness',
  // Fichas borradas del admin que Google todavía pedía (diciembre 2026). No se sabe su categoría: van al inicio.
  '/producto/PP026':          '/',
  '/producto/PP362':          '/',
  '/producto/PP-469':         '/',
  '/producto/PP-428':         '/',
  '/producto/PP-573':         '/',
  '/producto/PP368':          '/',
  '/producto/PP-451':         '/',
  '/producto/PP116':          '/',
  '/producto/PP-424':         '/',
};

// Slugs del sitio anterior sin equivalente en el mapa: /algo-g123, /es-ar/algo-g123r, /catalogo/algo-g123.
// Responden 410 (eliminada) con noindex, para que Google los descarte más rápido que con un 404.
const LEGACY_WIX_PATTERN = /^\/(?:es-ar\/|catalogo\/)?[^/.]+-g\d+[a-z]?$/i;

const app = express();
const PORT = process.env.PORT || 3000;

app.use(require('./middleware/redirectOnrender'));

// Encabezados de seguridad estándar en todas las respuestas:
// - HSTS: el navegador usa siempre HTTPS para promoplanet.ar (un año).
// - X-Frame-Options: otra web no puede mostrar este sitio dentro de un marco.
// - X-Content-Type-Options: el navegador respeta el tipo de archivo declarado.
// - Referrer-Policy: a otros sitios solo se les pasa el dominio, no la página exacta.
app.use((req, res, next) => {
  res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

// Rutas que solo piden los robots que buscan fallas (WordPress, PHP, archivos de configuración, copias de seguridad).
// Este sitio no tiene ninguna de ellas, así que se responde un 404 corto en el acto,
// sin armar la página de error completa ni tocar la base de datos.
const RUTA_ATAQUE_RE = /(?:^|\/)(?:wp-[^/]*|wordpress|xmlrpc\.php|phpmyadmin|pma|cgi-bin|\.git|\.svn|\.hg|\.env[^/]*|\.aws|\.ssh|\.htaccess|\.htpasswd|\.ds_store|vendor\/phpunit|server-status)(?:\/|$)|\.(?:php\d?|phtml|asp|aspx|jsp|cgi|sql|bak|old|swp|ini|log|yml|yaml|config|conf|env)$/i;

app.use((req, res, next) => {
  if (!RUTA_ATAQUE_RE.test(req.path)) return next();
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.status(404).type('text/plain').send('Not found');
});

// Comprime las respuestas de texto (HTML, JSON, CSS, JS, XML) para reducir el ancho de banda de salida.
// Las imágenes ya salen comprimidas (WebP/JPEG) y el middleware las deja pasar sin tocarlas.
app.use(compression());

const SESSION_SECRET = process.env.SESSION_SECRET;
if (!SESSION_SECRET) {
  throw new Error('Falta SESSION_SECRET. Definila en el .env o en Render.');
}

app.set('trust proxy', 1);

// Las sesiones se guardan en la base (Turso), así un reinicio de Render no cierra la sesión del admin.
app.use(session({
    store: new SesionesTurso(getClient),
    secret: SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true, maxAge: 8 * 60 * 60 * 1000, secure: 'auto', sameSite: 'lax' }, // 8h
}));

app.use(express.json({ limit: '20mb' }));
app.use(express.urlencoded({ extended: false, limit: '20mb' }));

app.use((req, res, next) => {
  if (req.method !== 'GET') return next();
  const cleanPath = req.path.replace(/\/$/, '') || '/';
  if (REDIRECTS_301[cleanPath]) return res.redirect(301, REDIRECTS_301[cleanPath]);
  if (LEGACY_WIX_PATTERN.test(cleanPath)) return render404(res, 410);
  next();
});

app.use('/api/auth', require('./routes/auth'));
app.use('/api/marcas', require('./routes/marcas'));
app.use('/api/productos', require('./routes/productos'));
app.use('/api/drive', require('./routes/drive'));
app.use('/api/consultas', require('./routes/consultas'));
app.use('/api/ia', require('./routes/ia'));
app.use('/api/suscripciones', require('./routes/suscripciones'));
app.use('/api/clientes', require('./routes/clientes'));
app.use('/api/propuestas', require('./routes/propuestas'));
app.use('/api/proveedores', require('./routes/proveedores'));
app.use('/api/mis-presupuestos', require('./routes/misPresupuestos'));

// Se bloquea /api/ salvo el proxy de imágenes, para que Google pueda rastrear las fotos de los productos.
// La regla más específica (Allow) gana sobre Disallow. Se lista primero por compatibilidad con otros rastreadores.
// Los rastreadores de herramientas de SEO/datos comerciales (Semrush, Ahrefs, Dataprovider) quedan excluidos
// por completo: no aportan tráfico y consumen ancho de banda del servidor.
app.get('/robots.txt', (req, res) => {
  res.type('text/plain');
  res.send([
    'User-agent: SemrushBot',
    'Disallow: /',
    '',
    'User-agent: AhrefsBot',
    'Disallow: /',
    '',
    'User-agent: Dataprovider.com',
    'Disallow: /',
    '',
    'User-agent: *',
    'Allow: /api/drive/imagen/',
    'Disallow: /api/',
    'Allow: /',
    '',
    'Sitemap: https://promoplanet.ar/sitemap.xml',
  ].join('\n'));
});

app.get('/sitemap.xml', async (req, res) => {
  try {
    const landingUrls = LANDINGS.map(l => {
      const seg = l.tipo === 'badge' ? '/sustentable'
        : l.tipo === 'categoria' ? `/categoria/${l.slug}`
        : `/ocasion/${l.slug}`;
      return `  <url><loc>https://promoplanet.ar${seg}</loc><changefreq>weekly</changefreq><priority>0.8</priority></url>`;
    }).join('\n');
    const productos = await getProductos({ soloPublicados: true });
    // Páginas por marca: solo las marcas con al menos un producto publicado.
    const marcas = await getMarcas().catch(() => []);
    const marcaUrls = marcas
      .filter(m => productos.some(p => Number(p.marca_id) === Number(m.id)))
      .map(m => `  <url><loc>https://promoplanet.ar/marca/${slugMarca(m.nombre)}</loc><changefreq>weekly</changefreq><priority>0.7</priority></url>`)
      .join('\n');
    // lastmod: fecha del último cambio de la ficha (o la de carga, en las que no se tocaron desde entonces).
    const prodUrls = productos.map(p => {
      const fecha = String(p.updated_at || p.fecha_carga || '').slice(0, 10);
      const lastmod = /^\d{4}-\d{2}-\d{2}$/.test(fecha) ? `<lastmod>${fecha}</lastmod>` : '';
      return `  <url><loc>https://promoplanet.ar/producto/${encodeURIComponent(p.codigo)}</loc>${lastmod}<changefreq>weekly</changefreq></url>`;
    }).join('\n');
    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url><loc>https://promoplanet.ar/</loc><changefreq>daily</changefreq><priority>1.0</priority></url>\n  <url><loc>https://promoplanet.ar/clientes</loc><changefreq>monthly</changefreq><priority>0.6</priority></url>\n${landingUrls}\n${marcaUrls ? marcaUrls + '\n' : ''}${prodUrls}\n</urlset>`;
    res.type('application/xml');
    res.send(xml);
  } catch (err) {
    res.status(500).send('Error generando sitemap');
  }
});

function escapeAttr(str) {
  return String(str || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeHtml(str) {
  return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function parseArray(val) {
  if (Array.isArray(val)) return val;
  if (typeof val === 'string') {
    try {
      const parsed = JSON.parse(val);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

const CANONICAL_PLACEHOLDER = '<link rel="canonical" href="https://promoplanet.ar/">';

// index.html se lee del disco una sola vez y se vuelve a leer solo si el archivo cambió.
// Antes se leía completo (unos 150 KB) en cada visita a una ficha, una landing o el catálogo.
const INDEX_HTML_PATH = path.join(__dirname, '..', 'index.html');
let indexHtmlCache = { mtimeMs: 0, html: '' };

function readIndexHtml() {
  const { mtimeMs } = fs.statSync(INDEX_HTML_PATH);
  if (mtimeMs !== indexHtmlCache.mtimeMs) {
    indexHtmlCache = { mtimeMs, html: fs.readFileSync(INDEX_HTML_PATH, 'utf8') };
  }
  return indexHtmlCache.html;
}

function renderSPA(res, canonicalPath) {
  const html = readIndexHtml();
  const replaced = html.replace(
    CANONICAL_PLACEHOLDER,
    `<link rel="canonical" href="https://promoplanet.ar${canonicalPath}">`
  );
  if (replaced === html) {
    console.warn(`[renderSPA] WARNING: canonical placeholder not found in index.html — path: ${canonicalPath}`);
  }
  res.set('Cache-Control', 'no-cache');
  res.send(replaced);
}

// status: 404 por defecto; 410 para URLs del sitio anterior que ya no existen.
function render404(res, status = 404) {
  res.status(status).set('Cache-Control', 'no-cache').send(`<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Página no encontrada — PromoPlanet</title>
<meta name="robots" content="noindex">
<link href="https://fonts.googleapis.com/css2?family=DM+Sans:ital,opsz,wght@0,9..40,300;0,9..40,400;0,9..40,500;0,9..40,600&display=swap" rel="stylesheet">
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{font-family:'DM Sans',sans-serif;color:#1a1f2e;background:#f4f5f7;min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:2rem}
  .num{font-size:7rem;font-weight:600;color:#003471;line-height:1}
  h1{font-size:1.5rem;font-weight:500;color:#003471;margin:.75rem 0 .5rem}
  p{color:#5a6070;margin-bottom:2rem;max-width:420px}
  .btn{display:inline-block;background:#00A8B4;color:#fff;text-decoration:none;border-radius:8px;padding:.75rem 2rem;font-weight:600;font-size:.95rem;transition:opacity .2s}
  .btn:hover{opacity:.85}
</style>
</head>
<body>
  <div class="num">404</div>
  <h1>Página no encontrada</h1>
  <p>El link que seguiste no existe o fue removido. Buscá lo que necesitás en el catálogo.</p>
  <a href="/" class="btn">Ir al catálogo</a>
</body>
</html>`);
}

// Error temporal (por ejemplo, la base de datos no responde).
// Google reintenta más tarde en lugar de indexar una página equivocada.
function render503(res) {
  res.status(503).set({ 'Cache-Control': 'no-store', 'Retry-After': '120' }).send(`<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Servicio no disponible — PromoPlanet</title>
<meta name="robots" content="noindex">
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{font-family:sans-serif;color:#1a1f2e;background:#f4f5f7;min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:2rem}
  h1{font-size:1.5rem;font-weight:500;color:#003471;margin-bottom:.75rem}
  p{color:#5a6070;margin-bottom:2rem;max-width:420px}
  .btn{display:inline-block;background:#00A8B4;color:#fff;text-decoration:none;border-radius:8px;padding:.75rem 2rem;font-weight:600;font-size:.95rem}
</style>
</head>
<body>
  <h1>Estamos con un inconveniente momentáneo</h1>
  <p>No pudimos cargar esta página. Probá de nuevo en unos minutos.</p>
  <a href="/" class="btn">Volver al inicio</a>
</body>
</html>`);
}

// Nombres de categoría para el texto de la ficha (los mismos que usa el catálogo en CATEGORIAS, dentro de index.html).
const CATEGORIA_NOMBRES = {
  bienestar:       'Bienestar y Autocuidado',
  bolsos_mochilas: 'Bolsos y Mochilas',
  drinkware:       'Drinkware',
  escritorio:      'Escritorio y Oficina',
  escritura:       'Escritura',
  hogar:           'Hogar y Cocina',
  indumentaria:    'Indumentaria Corporativa',
  llaveros:        'Llaveros y Accesorios',
  outdoors:        'Outdoors y Fitness',
  packaging:       'Packaging y Presentación',
  tecnologia:      'Tecnología',
};

// Contenido de la ficha dentro del HTML (nombre, descripción, datos y foto), para que Google lo lea sin ejecutar JavaScript.
// Usa el mismo contenedor #landing-seo que las categorías: el catálogo lo oculta solo cuando se navega a otra URL.
// Solo incluye campos públicos del producto.
function buildProductoSection(p, fotoId) {
  const lineas = String(p.descripcion || '').split('\n').map(s => s.trim()).filter(Boolean);
  const datos = [];
  // Se quita el punto final de cada dato, porque se unen con ". " y algunos ya vienen con punto.
  const limpio = v => String(v || '').trim().replace(/[.\s]+$/, '');
  if (limpio(p.material)) datos.push(`Material: ${escapeHtml(limpio(p.material))}`);
  if (limpio(p.medidas)) datos.push(`Medidas: ${escapeHtml(limpio(p.medidas))}`);
  if (limpio(p.colores)) datos.push(`Colores: ${escapeHtml(limpio(p.colores))}`);
  if (Number(p.minimo) > 0) datos.push(`Pedido mínimo: ${Number(p.minimo)} unidades`);

  const categoriaNombre = CATEGORIA_NOMBRES[p.categoria];
  const landing = LANDINGS.find(l => l.tipo === 'categoria' && l.filtro === p.categoria);
  let categoria = '';
  if (categoriaNombre) {
    categoria = landing
      ? ` Categoría: <a href="/categoria/${landing.slug}">${escapeHtml(categoriaNombre)}</a>.`
      : ` Categoría: ${escapeHtml(categoriaNombre)}.`;
  }

  let foto = '';
  if (fotoId) {
    const src = fotoId.startsWith('http') || fotoId.startsWith('/') ? fotoId : `/api/drive/imagen/${fotoId}?w=400&fmt=webp`;
    foto = `    <img src="${escapeAttr(src)}" alt="${escapeAttr(p.nombre)}" width="200" loading="lazy" style="display:block;width:200px;max-width:100%;height:auto;margin:0.75rem 0;border-radius:8px">\n`;
  }

  const parrafos = lineas.map(l => `    <p>${escapeHtml(l)}</p>\n`).join('');
  const lineaDatos = datos.length ? `    <p>${datos.join('. ')}.</p>\n` : '';
  return `<section id="landing-seo" data-tipo="producto" data-filtro="${escapeAttr(p.codigo)}">
  <div class="landing-intro">
    <h1>${escapeHtml(p.nombre)}</h1>
${parrafos}${foto}${lineaDatos}    <p>Código: ${escapeHtml(p.codigo)}.${categoria}</p>
  </div>
</section>`;
}

app.get('/producto/:codigo', async (req, res) => {
  const baseHtml = readIndexHtml();
  try {
    const p = await getProductoByCodigo(req.params.codigo);
    // Los productos en borrador solo se ven con la sesión de administración; el resto recibe 404.
    const esAdmin = !!(req.session && req.session.admin === true);
    if (!p) return render404(res);
    // Ficha en borrador: redirección temporal (302) a su categoría, para que Google no la tome como página rota.
    // Es temporal a propósito: el día que se publica, la ficha vuelve a verse sola, sin tocar nada.
    if (p.estado !== 'publicado' && !esAdmin) {
      const landingCat = LANDINGS.find(l => l.tipo === 'categoria' && l.filtro === p.categoria);
      res.set('Cache-Control', 'no-cache');
      return res.redirect(302, landingCat ? `/categoria/${landingCat.slug}` : '/');
    }
    const title = escapeAttr(`${p.nombre} — PromoPlanet`);
    const rawDesc = (p.descripcion || '').replace(/\n/g, ' ').trim();
    const genericDesc = 'Catálogo de productos promocionales personalizados para empresas. Drinkware, indumentaria, tecnología, packaging y más. Entregas en CABA y GBA.';
    let truncDesc;
    if (rawDesc) {
      if (rawDesc.length > 155) {
        const cut = rawDesc.lastIndexOf(' ', 155);
        truncDesc = rawDesc.slice(0, cut > 0 ? cut : 155) + '...';
      } else {
        truncDesc = rawDesc;
      }
    }
    const metaDesc = escapeAttr(truncDesc || genericDesc);
    const fotoId = Array.isArray(p.fotos) && p.fotos[0];
    // Marca real del producto (Quiksilver, Nautica, etc.), si tiene; si no, no se declara marca.
    let marcaNombre = '';
    if (p.marca_id) {
      try {
        const m = await getMarcaById(p.marca_id);
        marcaNombre = (m && m.nombre) || '';
      } catch (e) { marcaNombre = ''; }
    }
    // La imagen de la ficha (og:image y JSON-LD) se pide a 1200 px en JPEG, no el original de Drive:
    // Google y las redes sociales la descargan seguido y el original pesa varios MB.
    const image = fotoId
      ? (fotoId.startsWith('http') || fotoId.startsWith('/') ? fotoId : `https://promoplanet.ar/api/drive/imagen/${fotoId}?w=1200&fmt=jpg`)
      : 'https://promoplanet.ar/icon-512.png';
    const url = `https://promoplanet.ar/producto/${encodeURIComponent(p.codigo)}`;
    const meta = [
      `<title>${title}</title>`,
      `<meta property="og:title" content="${title}">`,
      `<meta property="og:description" content="${metaDesc}">`,
      `<meta property="og:image" content="${escapeAttr(image)}">`,
      `<meta property="og:url" content="${url}">`,
      `<meta property="og:type" content="product">`,
    ].join('\n');
    const jsonLd = {
      '@context': 'https://schema.org',
      '@type': 'Product',
      name: p.nombre || '',
      description: (p.descripcion || '').replace(/\n/g, ' ').slice(0, 500),
      sku: p.codigo || '',
      image,
    };
    if (marcaNombre) jsonLd.brand = { '@type': 'Brand', name: marcaNombre };
    const jsonLdScript = `<script type="application/ld+json">\n${JSON.stringify(jsonLd, null, 2)}\n</script>`;
    res.set('Cache-Control', 'no-cache');
    // Los reemplazos usan funciones para que un "$" dentro de la descripción no se interprete como patrón de replace().
    res.send(
      sinOgHome(baseHtml)
        .replace('<title>PromoPlanet — Productos promocionales y regalos corporativos en Buenos Aires</title>', () => meta)
        .replace('<meta name="description" content="Catálogo de productos promocionales personalizados para empresas. Drinkware, indumentaria, tecnología, packaging y más. Entregas en CABA y GBA.">', () => `<meta name="description" content="${metaDesc}">`)
        .replace('<link rel="canonical" href="https://promoplanet.ar/">', () => `<link rel="canonical" href="${url}">`)
        .replace('<h1>Productos promocionales<br>para equipos que <em>importan</em></h1>',
          '<p class="hero-h1-home">Productos promocionales<br>para equipos que <em>importan</em></p>')
        .replace('<!-- LANDING SEO SECTION -->', () => buildProductoSection(p, fotoId))
        .replace('</head>', () => `${jsonLdScript}\n</head>`)
    );
  } catch (err) {
    console.error('Producto render error:', err);
    render503(res);
  }
});

function buildLandingSection(landing, productos) {
  const items = productos.map(p =>
    `    <li><a href="/producto/${encodeURIComponent(p.codigo)}">${escapeHtml(p.nombre)}</a></li>`
  ).join('\n');
  return `<section id="landing-seo" data-tipo="${landing.tipo}" data-filtro="${landing.filtro}">
  <div class="landing-intro"><h1>${escapeHtml(landing.h1)}</h1><p>${escapeHtml(landing.intro[0])}</p><p>${escapeHtml(landing.intro[1])}</p></div>
  <ul class="landing-lista">
${items}
  </ul>
</section>`;
}

async function renderLanding(res, landing, canonicalUrl) {
  const baseHtml = readIndexHtml();
  try {
    const todos = await getProductos({ soloPublicados: true });
    const productos = todos.filter(p => {
      if (landing.tipo === 'categoria') return p.categoria === landing.filtro;
      if (landing.tipo === 'ocasion')   return parseArray(p.ocasiones).includes(landing.filtro);
      if (landing.tipo === 'badge')     return parseArray(p.badges).includes(landing.filtro);
      if (landing.tipo === 'marca')     return Number(p.marca_id) === Number(landing.filtro);
      return false;
    });
    const jsonLd = {
      '@context': 'https://schema.org',
      '@type': 'CollectionPage',
      name: landing.title,
      description: landing.description,
      url: canonicalUrl,
      mainEntity: {
        '@type': 'ItemList',
        itemListElement: productos.slice(0, 50).map((p, i) => ({
          '@type': 'ListItem',
          position: i + 1,
          url: `https://promoplanet.ar/producto/${encodeURIComponent(p.codigo)}`,
          name: p.nombre || '',
        })),
      },
    };
    const jsonLdScript = `<script type="application/ld+json">\n${JSON.stringify(jsonLd, null, 2)}\n</script>`;
    const headExtra = [
      `<meta property="og:title" content="${escapeAttr(landing.title)}">`,
      `<meta property="og:description" content="${escapeAttr(landing.description)}">`,
      `<meta property="og:url" content="${escapeAttr(canonicalUrl)}">`,
      `<meta property="og:type" content="website">`,
      `<meta property="og:image" content="https://promoplanet.ar/icon-512.png">`,
      jsonLdScript,
    ].join('\n');
    res.set('Cache-Control', 'no-cache');
    res.send(
      sinOgHome(baseHtml)
        .replace('<title>PromoPlanet — Productos promocionales y regalos corporativos en Buenos Aires</title>',
          `<title>${escapeAttr(landing.title)}</title>`)
        .replace('<meta name="description" content="Catálogo de productos promocionales personalizados para empresas. Drinkware, indumentaria, tecnología, packaging y más. Entregas en CABA y GBA.">',
          `<meta name="description" content="${escapeAttr(landing.description)}">`)
        .replace('<link rel="canonical" href="https://promoplanet.ar/">', `<link rel="canonical" href="${canonicalUrl}">`)
        .replace('<h1>Productos promocionales<br>para equipos que <em>importan</em></h1>',
          '<p class="hero-h1-home">Productos promocionales<br>para equipos que <em>importan</em></p>')
        .replace('<!-- LANDING SEO SECTION -->', buildLandingSection(landing, productos))
        .replace('</head>', `${headExtra}\n</head>`)
    );
  } catch (err) {
    console.error('Landing render error:', err);
    render503(res);
  }
}

app.get('/categoria/:slug', async (req, res) => {
  const landing = LANDINGS.find(l => l.tipo === 'categoria' && l.slug === req.params.slug);
  if (!landing) return render404(res);
  return renderLanding(res, landing, `https://promoplanet.ar/categoria/${landing.slug}`);
});

app.get('/ocasion/:slug', async (req, res) => {
  const landing = LANDINGS.find(l => l.tipo === 'ocasion' && l.slug === req.params.slug);
  if (!landing) return render404(res);
  return renderLanding(res, landing, `https://promoplanet.ar/ocasion/${landing.slug}`);
});

// Nombre de marca a dirección: minúsculas, sin acentos y con guiones (Victorinox Swiss Army → victorinox-swiss-army).
// La misma cuenta está en index.html (slugMarca) para que los dos lados armen la misma dirección.
function slugMarca(nombre) {
  return String(nombre || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/&/g, ' y ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

// Marca cargada con el nombre mal escrito ("Klean Kanteer"); cuando se corrija en el admin, la dirección vieja lleva a la nueva.
const MARCAS_RENOMBRADAS = { 'klean-kanteer': 'klean-kanteen' };

// Página por marca (/marca/stanley): los productos publicados de esa marca, con título y texto propios para Google.
app.get('/marca/:slug', async (req, res) => {
  let marca;
  let marcas = [];
  try {
    marcas = await getMarcas();
    marca = marcas.find(m => slugMarca(m.nombre) === req.params.slug);
  } catch (err) {
    console.error('Marca landing error:', err);
    return render503(res);
  }
  if (!marca) {
    // Direcciones viejas de marcas a las que se les corrigió el nombre: llevan a la nueva, si ya existe.
    const nueva = MARCAS_RENOMBRADAS[req.params.slug];
    if (nueva && marcas.some(m => slugMarca(m.nombre) === nueva)) return res.redirect(301, `/marca/${nueva}`);
    return render404(res);
  }
  // Una marca sin productos publicados no tiene página (evita páginas vacías en Google).
  try {
    const publicados = await getProductos({ soloPublicados: true });
    if (!publicados.some(p => Number(p.marca_id) === Number(marca.id))) return render404(res);
  } catch (err) {
    console.error('Marca landing error:', err);
    return render503(res);
  }
  const nombre = marca.nombre;
  const landing = {
    slug: slugMarca(nombre),
    tipo: 'marca',
    filtro: marca.id,
    h1: `Productos ${nombre} personalizados con logo`,
    title: `Productos ${nombre} con logo para empresas | PromoPlanet`,
    description: `Productos ${nombre} personalizados con logo para regalos corporativos y merchandising. Cotización para empresas, con entregas en CABA y GBA.`,
    intro: [
      `PromoPlanet ofrece productos ${nombre} para regalos empresariales y merchandising corporativo, personalizados con el logo de cada empresa.`,
      `Esta página reúne los productos ${nombre} del catálogo. Cada uno se cotiza según la cantidad y la técnica de personalización, para kits de bienvenida, eventos, reconocimientos y regalos de fin de año.`,
    ],
  };
  return renderLanding(res, landing, `https://promoplanet.ar/marca/${landing.slug}`);
});

app.get('/sustentable', async (req, res) => {
  const landing = LANDINGS.find(l => l.slug === 'sustentable');
  if (!landing) return render404(res);
  return renderLanding(res, landing, 'https://promoplanet.ar/sustentable');
});

// Página donde cada cliente entra con su mail y ve los presupuestos que se le enviaron.
// No se indexa en Google.
app.get('/mis-presupuestos', (req, res) => {
  res.set('Cache-Control', 'no-cache');
  res.set('X-Robots-Tag', 'noindex, nofollow');
  res.sendFile(path.join(__dirname, '..', 'mis-presupuestos.html'));
});

app.get('/clientes', (req, res) => {
  res.set('Cache-Control', 'no-cache');
  res.sendFile(path.join(__dirname, '..', 'clientes.html'));
});

const STATIC_CACHE = {
  html:  'no-cache',
  js:    'public, max-age=3600',
  css:   'public, max-age=3600',
  svg:   'public, max-age=604800',
  png:   'public, max-age=604800',
  jpg:   'public, max-age=604800',
  jpeg:  'public, max-age=604800',
  webp:  'public, max-age=604800',
  ico:   'public, max-age=604800',
  woff:  'public, max-age=604800',
  woff2: 'public, max-age=604800',
};

const STATIC_ALLOWED_FILES = new Set([
  '/',
  '/index.html',
  '/admin.html',
  '/propuesta.html',
  '/propuestas.html',
  '/clientes.html',
  '/favicon.ico',
  '/favicon-16x16.png',
  '/favicon-32x32.png',
  '/apple-touch-icon.png',
  '/icon-192.png',
  '/icon-512.png',
  '/PP_Slogan.png',
  '/og-image.jpg',
  '/logo-pp-color.svg',
  '/logo-pp-horizontal.svg',
  '/logo-pp-completo-blanco.svg',
  '/logo-pp-texto-blanco.svg',
  '/mariposa-blanca.svg',
  '/badges.js',
]);
const STATIC_ALLOWED_DIRS = ['/firma/', '/logos-clientes/', '/banners-marcas/', '/categorias-fotos/'];

// Herramientas internas: se pueden abrir, pero no deben aparecer en Google.
// No se bloquean en robots.txt a propósito: Google tiene que poder rastrearlas para ver el noindex.
const STATIC_NOINDEX = new Set(['admin.html', 'propuesta.html', 'propuestas.html']);

const _static = express.static(path.join(__dirname, '..'), {
  setHeaders(res, filePath) {
    const ext = path.extname(filePath).slice(1).toLowerCase();
    res.setHeader('Cache-Control', STATIC_CACHE[ext] ?? 'public, max-age=0');
    if (STATIC_NOINDEX.has(path.basename(filePath))) {
      res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    }
  },
});

function guardedStatic(req, res, next) {
  let p;
  try {
    p = decodeURIComponent(req.path);
  } catch {
    return next();
  }
  if (STATIC_ALLOWED_FILES.has(p) || STATIC_ALLOWED_DIRS.some(d => p.startsWith(d))) {
    return _static(req, res, next);
  }
  next();
}

app.use(guardedStatic);

app.get('*', (req, res) => {
  render404(res);
});

initDb()
  .then(async () => {
        try {
          await require('./lib/renombres').aplicarRenombres(getClient());
        } catch (err) {
          console.error('[renombres] No se pudieron aplicar:', err.message);
        }
        app.listen(PORT, () => {
                console.log(`PromoPlanet corriendo en http://localhost:${PORT}`);
                console.log(` Catálogo: http://localhost:${PORT}/`);
                console.log(` Admin: http://localhost:${PORT}/admin.html`);
        });
  })
  .catch(err => {
        console.error('Error al inicializar la base de datos:', err);
        process.exit(1);
  });
