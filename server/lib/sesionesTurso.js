// Guarda las sesiones del admin en la base de datos (Turso) en lugar de la memoria del servidor.
// Así, cuando Render reinicia o vuelve a publicar la web, la sesión abierta sigue valiendo
// y no hace falta volver a entrar con la contraseña.
const session = require('express-session');

// Cada cuánto se renueva el vencimiento en la base como máximo, para no escribir en cada pedido.
const RENOVAR_CADA_MS = 10 * 60 * 1000;
// Duración por defecto si la cookie no trae vencimiento.
const DURACION_MS = 8 * 60 * 60 * 1000;

class SesionesTurso extends session.Store {
  constructor(getClient) {
    super();
    this.getClient = getClient;
    this.ultimaRenovacion = new Map();
    this.ultimaLimpieza = 0;
  }

  vencimiento(sess) {
    const exp = sess && sess.cookie && sess.cookie.expires;
    const t = exp ? new Date(exp).getTime() : NaN;
    return Number.isFinite(t) ? t : Date.now() + DURACION_MS;
  }

  async limpiarVencidas() {
    if (Date.now() - this.ultimaLimpieza < 60 * 60 * 1000) return;
    this.ultimaLimpieza = Date.now();
    try {
      await this.getClient().execute({ sql: 'DELETE FROM sesiones WHERE expira < ?', args: [Date.now()] });
    } catch (err) {
      console.error('[sesiones] No se pudieron borrar las vencidas:', err.message);
    }
  }

  get(sid, cb) {
    this.getClient()
      .execute({ sql: 'SELECT datos, expira FROM sesiones WHERE sid = ?', args: [sid] })
      .then(r => {
        const fila = r.rows[0];
        if (!fila) return cb(null, null);
        if (Number(fila.expira) < Date.now()) {
          this.destroy(sid, () => {});
          return cb(null, null);
        }
        let datos = null;
        try { datos = JSON.parse(fila.datos); } catch {}
        cb(null, datos);
      })
      .catch(err => {
        // Si la base no responde, se trata como sesión cerrada en lugar de romper la página.
        console.error('[sesiones] Error al leer:', err.message);
        cb(null, null);
      });
  }

  set(sid, sess, cb = () => {}) {
    this.ultimaRenovacion.set(sid, Date.now());
    this.getClient()
      .execute({
        sql: 'INSERT INTO sesiones (sid, datos, expira) VALUES (?, ?, ?) ON CONFLICT(sid) DO UPDATE SET datos = excluded.datos, expira = excluded.expira',
        args: [sid, JSON.stringify(sess), this.vencimiento(sess)],
      })
      .then(() => { cb(null); this.limpiarVencidas(); })
      .catch(err => {
        console.error('[sesiones] Error al guardar:', err.message);
        cb(err);
      });
  }

  touch(sid, sess, cb = () => {}) {
    const ultima = this.ultimaRenovacion.get(sid) || 0;
    if (Date.now() - ultima < RENOVAR_CADA_MS) return cb(null);
    this.ultimaRenovacion.set(sid, Date.now());
    this.getClient()
      .execute({ sql: 'UPDATE sesiones SET expira = ? WHERE sid = ?', args: [this.vencimiento(sess), sid] })
      .then(() => cb(null))
      .catch(err => {
        console.error('[sesiones] Error al renovar:', err.message);
        cb(null);
      });
  }

  destroy(sid, cb = () => {}) {
    this.ultimaRenovacion.delete(sid);
    this.getClient()
      .execute({ sql: 'DELETE FROM sesiones WHERE sid = ?', args: [sid] })
      .then(() => cb(null))
      .catch(err => {
        console.error('[sesiones] Error al borrar:', err.message);
        cb(err);
      });
  }
}

module.exports = { SesionesTurso };
