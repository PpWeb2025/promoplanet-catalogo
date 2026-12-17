// Límite de pedidos por visitante, guardado en memoria (se reinicia con cada deploy).
// Sirve para frenar robots que prueban contraseñas o mandan formularios en cantidad.

// La web pasa por Cloudflare: la IP real del visitante viene en CF-Connecting-IP.
// Si no está (pedido directo a Render), se usa la IP que ve Express.
function ipCliente(req) {
  const cf = req.headers['cf-connecting-ip'];
  if (typeof cf === 'string' && cf.length > 0 && cf.length < 64) return cf.trim();
  return req.ip || 'desconocida';
}

// Crea un contador con ventana fija.
//   max:      pedidos permitidos por visitante dentro de la ventana
//   ventanaMs: duración de la ventana en milisegundos
//   maxTotal: tope opcional sumando todos los visitantes (por si un robot cambia de IP)
function crearLimite({ max, ventanaMs, maxTotal = 0 }) {
  const porIp = new Map();
  let total = { cuenta: 0, desde: Date.now() };

  // Limpieza periódica para que el mapa no crezca sin fin
  setInterval(() => {
    const ahora = Date.now();
    for (const [ip, r] of porIp) {
      if (ahora - r.desde > ventanaMs) porIp.delete(ip);
    }
  }, ventanaMs).unref();

  function registro(req) {
    const ahora = Date.now();
    const ip = ipCliente(req);
    let r = porIp.get(ip);
    if (!r || ahora - r.desde > ventanaMs) {
      r = { cuenta: 0, desde: ahora };
      porIp.set(ip, r);
    }
    if (ahora - total.desde > ventanaMs) total = { cuenta: 0, desde: ahora };
    return r;
  }

  return {
    // true si el visitante ya llegó al límite
    excedido(req) {
      const r = registro(req);
      return r.cuenta >= max || (maxTotal > 0 && total.cuenta >= maxTotal);
    },
    // Suma un pedido al visitante (y al total)
    sumar(req) {
      const r = registro(req);
      r.cuenta += 1;
      total.cuenta += 1;
    },
    // Borra el contador del visitante (por ejemplo, después de un login correcto)
    reiniciar(req) {
      porIp.delete(ipCliente(req));
    },
    // Segundos que faltan para que el visitante pueda volver a intentar
    segundosRestantes(req) {
      const r = registro(req);
      const finIp = r.desde + ventanaMs;
      const finTotal = total.desde + ventanaMs;
      const fin = r.cuenta >= max ? finIp : finTotal;
      return Math.max(1, Math.ceil((fin - Date.now()) / 1000));
    },
  };
}

// Middleware simple: cuenta cada pedido y corta con 429 al pasar el límite.
function limitar(opciones, mensaje) {
  const limite = crearLimite(opciones);
  return (req, res, next) => {
    if (limite.excedido(req)) {
      res.set('Retry-After', String(limite.segundosRestantes(req)));
      return res.status(429).json({ error: mensaje });
    }
    limite.sumar(req);
    next();
  };
}

module.exports = { crearLimite, limitar, ipCliente };
