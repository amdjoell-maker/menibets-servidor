/* ============================================================
   CASHBATTLE — SERVIDOR
   Un solo archivo. Maneja:
     - Cuentas de jugadores (correo + contraseña)
     - Libro contable: CADA peso deja su linea
     - Depositos por Stripe (webhook acredita automatico)
     - Retiros con cola de aprobacion
     - Partidas: cobra entrada, paga al ganador
     - Panel de administrador (/admin)
   ============================================================ */

const express = require('express');
const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const path = require('path');

const PORT = process.env.PORT || 8080;
const JWT_SECRET = process.env.JWT_SECRET || 'cambia-esto-en-produccion';
const ADMIN_KEY = process.env.ADMIN_KEY || 'cambia-esta-clave-admin';
const STRIPE_KEY = process.env.STRIPE_SECRET_KEY || '';
const STRIPE_WH = process.env.STRIPE_WEBHOOK_SECRET || '';
const SITE_URL = process.env.SITE_URL || 'http://localhost:8080';

const stripe = STRIPE_KEY ? require('stripe')(STRIPE_KEY) : null;

/* ============ REGLAS DEL NEGOCIO (cambialas aqui) ============ */
const REG_BONUS = 25;          // BC de regalo al registrarse
const PLAYERS_PER_MATCH = 5;   // jugadores por sala
const MIN_REAL_PLAYERS = 3;    // minimo de personas reales para partida de dinero
const RAKE_PCT = 0.03;         // 3% reembolso al jugador
const WEEKLY_PCT = 0.02;       // 2% al pote semanal
const MIN_DEPOSIT_WD = 50;     // deposito minimo acumulado para poder retirar (RD$)
const MIN_MATCHES_WD = 1;      // partidas minimas para poder retirar

/* ============ RETIROS AUTOMATICOS ============
   El sistema APRUEBA solo los retiros que pasan todas las reglas.
   Los que no pasan quedan en revision manual. Asi tu trabajo diario
   se reduce a ejecutar los pagos aprobados, no a revisar uno por uno. */
const AUTO = {
  activo: true,
  montoMax: 5000,          // RD$ — sobre esto siempre revisa una persona
  porDia: 15000,           // RD$ — tope que el sistema aprueba por jugador al dia
  totalDia: 60000,         // RD$ — tope global diario del sistema
  horasCuenta: 24,         // la cuenta debe tener al menos estas horas
  minPartidas: 3,          // partidas jugadas minimas
  jugadoMinimo: 0.5,       // debe haber jugado al menos 50% de lo depositado
  esperaDeposito: 24,      // horas desde el ultimo deposito con tarjeta (anti-contracargo)
};

/* Devuelve {aprobar:true} o {aprobar:false, motivo:'...'} */
function revisarRetiro(usuarioId, monto) {
  if (!AUTO.activo) return { aprobar: false, motivo: 'aprobacion automatica desactivada' };
  const u = db.prepare('SELECT * FROM usuarios WHERE id = ?').get(usuarioId);
  if (!u) return { aprobar: false, motivo: 'usuario no existe' };
  if (u.bloqueado) return { aprobar: false, motivo: 'cuenta bloqueada' };

  if (monto > AUTO.montoMax)
    return { aprobar: false, motivo: `monto mayor a RD$${AUTO.montoMax}` };

  // edad de la cuenta
  const horas = (Date.now() - new Date(u.creado).getTime()) / 3600000;
  if (horas < AUTO.horasCuenta)
    return { aprobar: false, motivo: 'cuenta con menos de 24 horas' };

  if (u.partidas < AUTO.minPartidas)
    return { aprobar: false, motivo: `solo ${u.partidas} partidas jugadas` };

  // ¿jugo de verdad o solo deposito y quiere sacar? (lavado / abuso de bono)
  if (u.depositado_total > 0 && u.jugado_total < u.depositado_total * AUTO.jugadoMinimo)
    return { aprobar: false, motivo: 'jugo menos del 50% de lo depositado' };

  // anti-contracargo: no pagar sobre depositos con tarjeta muy recientes
  const depReciente = db.prepare(`SELECT COUNT(*) c FROM depositos
    WHERE usuario_id = ? AND metodo = 'stripe' AND estado = 'acreditado'
    AND fecha > datetime('now','-${AUTO.esperaDeposito} hours')`).get(usuarioId);
  if (depReciente.c > 0)
    return { aprobar: false, motivo: 'deposito con tarjeta hace menos de 24h' };

  // tope diario del jugador
  const hoyUsuario = db.prepare(`SELECT IFNULL(SUM(monto),0) s FROM retiros
    WHERE usuario_id = ? AND estado IN ('aprobado','pagado')
    AND fecha > datetime('now','-1 day')`).get(usuarioId);
  if (hoyUsuario.s + monto > AUTO.porDia)
    return { aprobar: false, motivo: 'supera su tope diario' };

  // tope global del sistema
  const hoyTotal = db.prepare(`SELECT IFNULL(SUM(monto),0) s FROM retiros
    WHERE estado IN ('aprobado','pagado') AND fecha > datetime('now','-1 day')`).get();
  if (hoyTotal.s + monto > AUTO.totalDia)
    return { aprobar: false, motivo: 'tope global diario alcanzado' };

  // mismos datos de pago usados por otra cuenta = posible multicuenta
  return { aprobar: true };
}

const TIERS = {
  bronce: { name: 'BRONCE',    entry: 50,   kill: 25  },
  plata:  { name: 'PLATA',     entry: 100,  kill: 50  },
  oro:    { name: 'ORO',       entry: 250,  kill: 125 },
  vip:    { name: 'VIP',       entry: 500,  kill: 250 },
  patron: { name: 'EL PATRON', entry: 1000, kill: 500 },
};

/* ---- DEPOSITOS: monto libre con bono por volumen ----
   El jugador puede recargar CUALQUIER monto entre el minimo y el maximo.
   El bono se calcula por escalones: mientras mas recarga, mas BC extra recibe. */
const DEPOSITO_MIN = 100;      // RD$ minimo por recarga
const DEPOSITO_MAX = 25000;    // RD$ maximo por recarga (limite antifraude)

// Escalones de bono: desde X pesos, recibe Y% extra en Balance
const BONOS = [
  { desde: 5000, pct: 0.25 },
  { desde: 2000, pct: 0.20 },
  { desde: 1000, pct: 0.15 },
  { desde: 500,  pct: 0.10 },
  { desde: 200,  pct: 0.05 },
  { desde: 0,    pct: 0    },
];

function bonoPct(rd) {
  for (const b of BONOS) if (rd >= b.desde) return b.pct;
  return 0;
}
// Convierte pesos a Balance. ESTA es la unica fuente de verdad del precio:
// el navegador nunca decide cuanto vale una recarga.
function calcularBC(rd) {
  return Math.floor(rd * (1 + bonoPct(rd)));
}
// Valida y normaliza el monto que llega del navegador
function montoValido(v) {
  const rd = Math.floor(Number(v));
  if (!Number.isFinite(rd)) return null;
  if (rd < DEPOSITO_MIN || rd > DEPOSITO_MAX) return null;
  return rd;
}

/* ==================== BASE DE DATOS ==================== */
const DB_FILE = process.env.DB_PATH || './datos/menibets.db';
try { require('fs').mkdirSync(require('path').dirname(DB_FILE), { recursive: true }); } catch (e) {}
const db = new Database(DB_FILE);
console.log('Base de datos:', DB_FILE);
db.pragma('journal_mode = WAL');

db.exec(`
CREATE TABLE IF NOT EXISTS usuarios (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT UNIQUE NOT NULL,
  pass_hash TEXT NOT NULL,
  usuario TEXT UNIQUE NOT NULL,
  saldo REAL NOT NULL DEFAULT 0,
  depositado_total REAL NOT NULL DEFAULT 0,
  jugado_total REAL NOT NULL DEFAULT 0,
  rake_pool REAL NOT NULL DEFAULT 0,
  partidas INTEGER NOT NULL DEFAULT 0,
  bajas INTEGER NOT NULL DEFAULT 0,
  victorias INTEGER NOT NULL DEFAULT 0,
  xp INTEGER NOT NULL DEFAULT 0,
  cedula TEXT,
  verificado INTEGER NOT NULL DEFAULT 0,
  bloqueado INTEGER NOT NULL DEFAULT 0,
  creado TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS movimientos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  usuario_id INTEGER NOT NULL,
  tipo TEXT NOT NULL,          -- deposito | entrada | premio | retiro | rake | bono | ajuste
  monto REAL NOT NULL,         -- positivo entra, negativo sale
  saldo_despues REAL NOT NULL,
  referencia TEXT,
  nota TEXT,
  fecha TEXT NOT NULL,
  FOREIGN KEY(usuario_id) REFERENCES usuarios(id)
);

CREATE TABLE IF NOT EXISTS depositos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  usuario_id INTEGER NOT NULL,
  monto_rd REAL NOT NULL,
  bc_acreditado REAL NOT NULL,
  metodo TEXT NOT NULL,        -- stripe | transferencia | caribe | zelle
  referencia TEXT,
  estado TEXT NOT NULL,        -- pendiente | acreditado | rechazado
  fecha TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS retiros (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  usuario_id INTEGER NOT NULL,
  monto REAL NOT NULL,
  metodo TEXT NOT NULL,        -- transferencia | caribe | western | whatsapp
  datos TEXT NOT NULL,         -- JSON con los datos de pago del jugador
  estado TEXT NOT NULL,        -- pendiente | pagado | rechazado
  comprobante TEXT,
  fecha TEXT NOT NULL,
  fecha_pago TEXT
);

CREATE TABLE IF NOT EXISTS partidas (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tier TEXT NOT NULL,
  entrada REAL NOT NULL,
  jugadores INTEGER NOT NULL,
  pozo REAL NOT NULL,
  premio_pagado REAL NOT NULL DEFAULT 0,
  ganador_id INTEGER,
  margen REAL NOT NULL DEFAULT 0,
  estado TEXT NOT NULL,        -- esperando | jugando | terminada
  fecha TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS participaciones (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  partida_id INTEGER NOT NULL,
  usuario_id INTEGER NOT NULL,
  bajas INTEGER NOT NULL DEFAULT 0,
  posicion INTEGER,
  cobrado REAL NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS caja (
  clave TEXT PRIMARY KEY,
  valor REAL NOT NULL
);
INSERT OR IGNORE INTO caja (clave, valor) VALUES ('pote_semanal', 0);
`);

const now = () => new Date().toISOString();

/* ---- El corazon de la contabilidad: nada mueve saldo sin pasar por aqui ---- */
const mover = db.transaction((usuarioId, tipo, monto, referencia, nota) => {
  const u = db.prepare('SELECT saldo FROM usuarios WHERE id = ?').get(usuarioId);
  if (!u) throw new Error('usuario no existe');
  const nuevo = +(u.saldo + monto).toFixed(2);
  if (nuevo < -0.001) throw new Error('saldo insuficiente');
  db.prepare('UPDATE usuarios SET saldo = ? WHERE id = ?').run(nuevo, usuarioId);
  db.prepare(`INSERT INTO movimientos (usuario_id, tipo, monto, saldo_despues, referencia, nota, fecha)
              VALUES (?,?,?,?,?,?,?)`)
    .run(usuarioId, tipo, monto, nuevo, referencia || null, nota || null, now());
  return nuevo;
});

const caja = {
  get(k) { const r = db.prepare('SELECT valor FROM caja WHERE clave = ?').get(k); return r ? r.valor : 0; },
  add(k, v) { db.prepare('UPDATE caja SET valor = valor + ? WHERE clave = ?').run(v, k); },
};

/* ==================== APP ==================== */
const app = express();

/* ---- CORS ----
   El sitio vive en Netlify y el servidor en Railway: son dominios distintos.
   Sin esto, el navegador bloquea TODAS las llamadas (recargar, retirar, login).
   Si quieres restringirlo, pon la variable ORIGENES con tus dominios separados
   por coma, ej: ORIGENES="https://menibets.netlify.app,https://menibets.com" */
const ORIGENES = (process.env.ORIGENES || '').split(',').map(s => s.trim()).filter(Boolean);
app.use((req, res, next) => {
  const origen = req.headers.origin;
  if (origen && (ORIGENES.length === 0 || ORIGENES.includes(origen))) {
    res.setHeader('Access-Control-Allow-Origin', origen);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,X-Admin-Key');
  res.setHeader('Access-Control-Max-Age', '86400');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// El webhook de Stripe necesita el cuerpo crudo — va ANTES del express.json()
app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), (req, res) => {
  if (!stripe) return res.status(400).send('stripe no configurado');
  let evt;
  try {
    // NUNCA aceptamos un webhook sin firma verificada: sin esto, cualquiera
    // podria mandar un evento falso y acreditarse saldo gratis.
    if (!STRIPE_WH) {
      console.error('FALTA STRIPE_WEBHOOK_SECRET — webhook rechazado');
      return res.status(500).send('webhook no configurado');
    }
    evt = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], STRIPE_WH);
  } catch (e) {
    console.error('webhook invalido:', e.message);
    return res.status(400).send('firma invalida');
  }

  if (evt.type === 'checkout.session.completed') {
    const s = evt.data.object;
    const usuarioId = parseInt(s.metadata.usuario_id, 10);
    // El monto REAL cobrado lo dice Stripe, no el navegador.
    const rd = Math.round((s.amount_total || 0) / 100);
    const bc = calcularBC(rd);
    if (usuarioId && rd > 0 && s.payment_status === 'paid') {
      const yaExiste = db.prepare('SELECT id FROM depositos WHERE referencia = ?').get(s.id);
      if (!yaExiste) {  // idempotente: Stripe puede reenviar el mismo evento
        db.prepare(`INSERT INTO depositos (usuario_id, monto_rd, bc_acreditado, metodo, referencia, estado, fecha)
                    VALUES (?,?,?,'stripe',?,'acreditado',?)`)
          .run(usuarioId, rd, bc, s.id, now());
        db.prepare('UPDATE usuarios SET depositado_total = depositado_total + ? WHERE id = ?')
          .run(rd, usuarioId);
        mover(usuarioId, 'deposito', bc, s.id, `Stripe RD$${rd}`);
        console.log(`Deposito acreditado: usuario ${usuarioId} RD$${rd} -> +${bc} BC`);
      }
    }
  }
  res.json({ recibido: true });
});

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

/* ---- Autenticacion ---- */
function auth(req, res, next) {
  const h = req.headers.authorization || '';
  const t = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!t) return res.status(401).json({ error: 'sin sesion' });
  try {
    req.userId = jwt.verify(t, JWT_SECRET).id;
    const u = db.prepare('SELECT bloqueado FROM usuarios WHERE id = ?').get(req.userId);
    if (!u || u.bloqueado) return res.status(403).json({ error: 'cuenta bloqueada' });
    next();
  } catch { res.status(401).json({ error: 'sesion invalida' }); }
}
function admin(req, res, next) {
  const k = req.headers['x-admin-key'] || req.query.key;
  if (k !== ADMIN_KEY) return res.status(403).json({ error: 'no autorizado' });
  next();
}
const perfil = (id) => db.prepare(`SELECT id,email,usuario,saldo,depositado_total,jugado_total,rake_pool,
  partidas,bajas,victorias,xp,verificado FROM usuarios WHERE id = ?`).get(id);

/* ---- Registro / login ---- */
app.post('/api/registro', (req, res) => {
  const { email, password, usuario } = req.body || {};
  if (!email || !password || !usuario) return res.status(400).json({ error: 'faltan datos' });
  if (password.length < 6) return res.status(400).json({ error: 'contrasena muy corta' });
  if (!/^[A-Za-z0-9_.-]{3,14}$/.test(usuario)) return res.status(400).json({ error: 'nombre de jugador invalido' });
  try {
    const r = db.prepare(`INSERT INTO usuarios (email, pass_hash, usuario, creado) VALUES (?,?,?,?)`)
      .run(email.toLowerCase().trim(), bcrypt.hashSync(password, 10), usuario.trim(), now());
    mover(r.lastInsertRowid, 'bono', REG_BONUS, null, 'Bono de registro');
    const token = jwt.sign({ id: r.lastInsertRowid }, JWT_SECRET, { expiresIn: '30d' });
    res.json({ token, perfil: perfil(r.lastInsertRowid) });
  } catch (e) {
    res.status(400).json({ error: 'ese correo o nombre ya existe' });
  }
});

app.post('/api/login', (req, res) => {
  const { email, password } = req.body || {};
  const u = db.prepare('SELECT * FROM usuarios WHERE email = ?').get((email || '').toLowerCase().trim());
  if (!u || !bcrypt.compareSync(password || '', u.pass_hash))
    return res.status(401).json({ error: 'correo o contrasena incorrectos' });
  if (u.bloqueado) return res.status(403).json({ error: 'cuenta bloqueada' });
  res.json({ token: jwt.sign({ id: u.id }, JWT_SECRET, { expiresIn: '30d' }), perfil: perfil(u.id) });
});

app.get('/api/perfil', auth, (req, res) => res.json(perfil(req.userId)));

app.get('/api/movimientos', auth, (req, res) => {
  res.json(db.prepare('SELECT tipo,monto,saldo_despues,nota,fecha FROM movimientos WHERE usuario_id = ? ORDER BY id DESC LIMIT 50')
    .all(req.userId));
});

/* ---- Depositos ---- */
app.post('/api/deposito/stripe', auth, async (req, res) => {
  if (!stripe) return res.status(400).json({ error: 'stripe no configurado' });
  // El navegador solo dice CUANTO quiere pagar; el precio y los BC los calcula el servidor.
  const rd = montoValido(req.body.monto);
  if (rd === null) {
    return res.status(400).json({
      error: `El monto debe ser entre RD$${DEPOSITO_MIN} y RD$${DEPOSITO_MAX.toLocaleString('es-DO')}`,
    });
  }
  const bc = calcularBC(rd);
  const pct = Math.round(bonoPct(rd) * 100);
  try {
    const s = await stripe.checkout.sessions.create({
      mode: 'payment',
      line_items: [{
        price_data: {
          currency: 'dop',
          product_data: {
            name: `${bc.toLocaleString('es-DO')} Balance`,
            description: pct > 0 ? `Recarga de RD$${rd} con ${pct}% extra` : `Recarga de RD$${rd}`,
          },
          unit_amount: rd * 100,   // Stripe usa centavos
        },
        quantity: 1,
      }],
      metadata: { usuario_id: String(req.userId), monto_rd: String(rd) },
      success_url: `${SITE_URL}/?deposito=ok`,
      cancel_url: `${SITE_URL}/?deposito=cancelado`,
    });
    res.json({ url: s.url, monto: rd, bc, bono: pct });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Cotizador: el cajero pregunta "¿cuántos BC me dan por X pesos?" antes de pagar
app.get('/api/deposito/cotizar', (req, res) => {
  const rd = montoValido(req.query.monto);
  if (rd === null) {
    return res.status(400).json({ error: 'monto fuera de rango', min: DEPOSITO_MIN, max: DEPOSITO_MAX });
  }
  res.json({ monto: rd, bc: calcularBC(rd), bono: Math.round(bonoPct(rd) * 100), min: DEPOSITO_MIN, max: DEPOSITO_MAX });
});

// Limites y escalones para que el cajero los muestre
app.get('/api/deposito/config', (req, res) => {
  res.json({ min: DEPOSITO_MIN, max: DEPOSITO_MAX, bonos: BONOS });
});

// Deposito manual: el jugador reporta su transferencia y tu la apruebas en el panel
app.post('/api/deposito/manual', auth, (req, res) => {
  const { monto_rd, metodo, referencia } = req.body || {};
  if (!monto_rd || monto_rd <= 0) return res.status(400).json({ error: 'monto invalido' });
  db.prepare(`INSERT INTO depositos (usuario_id, monto_rd, bc_acreditado, metodo, referencia, estado, fecha)
              VALUES (?,?,?,?,?,'pendiente',?)`)
    .run(req.userId, monto_rd, monto_rd, metodo || 'transferencia', referencia || '', now());
  res.json({ ok: true, mensaje: 'Reportado. Se acredita cuando confirmemos el pago.' });
});

/* ---- Retiros ---- */
app.post('/api/retiro', auth, (req, res) => {
  const u = db.prepare('SELECT * FROM usuarios WHERE id = ?').get(req.userId);
  if (u.saldo <= 0) return res.status(400).json({ error: 'no tienes saldo' });
  if (u.depositado_total < MIN_DEPOSIT_WD)
    return res.status(400).json({ error: `necesitas depositar al menos RD$${MIN_DEPOSIT_WD}` });
  if (u.partidas < MIN_MATCHES_WD)
    return res.status(400).json({ error: `necesitas jugar al menos ${MIN_MATCHES_WD} partida` });
  const { metodo, datos } = req.body || {};
  if (!metodo || !datos) return res.status(400).json({ error: 'faltan datos de pago' });

  const monto = u.saldo;  // el retiro saca el saldo completo

  // Datos de pago repetidos en otra cuenta = posible multicuenta
  const huella = JSON.stringify(datos).toLowerCase().replace(/\s/g, '');
  const mismoDato = db.prepare(`SELECT COUNT(*) c FROM retiros
    WHERE usuario_id != ? AND replace(lower(datos),' ','') = ?`).get(req.userId, huella);

  let veredicto = revisarRetiro(req.userId, monto);
  if (mismoDato.c > 0) veredicto = { aprobar: false, motivo: 'datos de pago usados por otra cuenta' };

  const estado = veredicto.aprobar ? 'aprobado' : 'pendiente';
  const nota = veredicto.aprobar ? 'APROBADO AUTOMATICO' : ('REVISAR: ' + veredicto.motivo);
  const r = db.prepare(`INSERT INTO retiros (usuario_id, monto, metodo, datos, estado, comprobante, fecha)
                        VALUES (?,?,?,?,?,?,?)`)
    .run(req.userId, monto, metodo, JSON.stringify(datos), estado, nota, now());
  mover(req.userId, 'retiro', -monto, `RET-${r.lastInsertRowid}`, `Retiro por ${metodo}`);
  res.json({
    ok: true, codigo: `CB-${r.lastInsertRowid}`, monto, estado,
    mensaje: veredicto.aprobar
      ? 'Retiro aprobado. Tu pago sale en el proximo lote.'
      : 'Retiro recibido. Esta en revision y se paga en un maximo de 24 horas.',
  });
});

/* ---- Partidas ---- */
app.post('/api/partida/entrar', auth, (req, res) => {
  const tier = TIERS[req.body.tier];
  if (!tier) return res.status(400).json({ error: 'mesa invalida' });
  const u = db.prepare('SELECT saldo FROM usuarios WHERE id = ?').get(req.userId);
  if (u.saldo < tier.entry) return res.status(400).json({ error: 'saldo insuficiente' });

  // busca sala esperando en esa mesa, o crea una
  let p = db.prepare(`SELECT * FROM partidas WHERE tier = ? AND estado = 'esperando'
                      AND jugadores < ? ORDER BY id LIMIT 1`).get(req.body.tier, PLAYERS_PER_MATCH);
  if (!p) {
    const r = db.prepare(`INSERT INTO partidas (tier, entrada, jugadores, pozo, estado, fecha)
                          VALUES (?,?,0,0,'esperando',?)`).run(req.body.tier, tier.entry, now());
    p = db.prepare('SELECT * FROM partidas WHERE id = ?').get(r.lastInsertRowid);
  }
  const yaEsta = db.prepare('SELECT id FROM participaciones WHERE partida_id = ? AND usuario_id = ?')
    .get(p.id, req.userId);
  if (yaEsta) return res.json({ partida_id: p.id, jugadores: p.jugadores });

  mover(req.userId, 'entrada', -tier.entry, `P-${p.id}`, `Entrada ${tier.name}`);
  db.prepare('UPDATE usuarios SET jugado_total = jugado_total + ?, rake_pool = rake_pool + ? WHERE id = ?')
    .run(tier.entry, tier.entry * RAKE_PCT, req.userId);
  caja.add('pote_semanal', tier.entry * WEEKLY_PCT);
  db.prepare('INSERT INTO participaciones (partida_id, usuario_id) VALUES (?,?)').run(p.id, req.userId);
  db.prepare('UPDATE partidas SET jugadores = jugadores + 1, pozo = pozo + ? WHERE id = ?')
    .run(tier.entry, p.id);

  const act = db.prepare('SELECT * FROM partidas WHERE id = ?').get(p.id);
  const lista = db.prepare(`SELECT u.usuario FROM participaciones pa JOIN usuarios u ON u.id = pa.usuario_id
                            WHERE pa.partida_id = ?`).all(p.id).map(x => x.usuario);
  res.json({
    partida_id: p.id, jugadores: act.jugadores, pozo: act.pozo,
    faltan: PLAYERS_PER_MATCH - act.jugadores, lista,
    listo: act.jugadores >= MIN_REAL_PLAYERS,
  });
});

// Cancelar antes de arrancar: devuelve la entrada completa
app.post('/api/partida/cancelar', auth, (req, res) => {
  const p = db.prepare('SELECT * FROM partidas WHERE id = ?').get(req.body.partida_id);
  if (!p || p.estado !== 'esperando') return res.status(400).json({ error: 'la partida ya arranco' });
  const pa = db.prepare('SELECT * FROM participaciones WHERE partida_id = ? AND usuario_id = ?')
    .get(p.id, req.userId);
  if (!pa) return res.status(400).json({ error: 'no estas en esa partida' });
  db.prepare('DELETE FROM participaciones WHERE id = ?').run(pa.id);
  db.prepare('UPDATE partidas SET jugadores = jugadores - 1, pozo = pozo - ? WHERE id = ?').run(p.entrada, p.id);
  db.prepare('UPDATE usuarios SET jugado_total = jugado_total - ?, rake_pool = rake_pool - ? WHERE id = ?')
    .run(p.entrada, p.entrada * RAKE_PCT, req.userId);
  caja.add('pote_semanal', -p.entrada * WEEKLY_PCT);
  mover(req.userId, 'entrada', p.entrada, `P-${p.id}`, 'Entrada devuelta (sala incompleta)');
  res.json({ ok: true, devuelto: p.entrada });
});

// Fin de partida: paga al ganador SUS BAJAS. Nadie mas cobra.
app.post('/api/partida/resultado', auth, (req, res) => {
  const { partida_id, ganador_usuario, resultados } = req.body || {};
  const p = db.prepare('SELECT * FROM partidas WHERE id = ?').get(partida_id);
  if (!p) return res.status(404).json({ error: 'partida no existe' });
  if (p.estado === 'terminada') return res.json({ ok: true, ya: true });

  const tier = TIERS[p.tier];
  const gan = db.prepare('SELECT id FROM usuarios WHERE usuario = ?').get(ganador_usuario);
  let pagado = 0;

  (resultados || []).forEach(r => {
    const u = db.prepare('SELECT id FROM usuarios WHERE usuario = ?').get(r.usuario);
    if (!u) return;
    db.prepare(`UPDATE participaciones SET bajas = ?, posicion = ? WHERE partida_id = ? AND usuario_id = ?`)
      .run(r.bajas || 0, r.posicion || null, p.id, u.id);
    db.prepare('UPDATE usuarios SET partidas = partidas + 1, bajas = bajas + ?, xp = xp + ? WHERE id = ?')
      .run(r.bajas || 0, 20 + (r.bajas || 0) * 10, u.id);
    if (gan && u.id === gan.id) {
      const premio = (r.bajas || 0) * tier.kill;
      if (premio > 0) { mover(u.id, 'premio', premio, `P-${p.id}`, `Premio ${tier.name}`); pagado += premio; }
      db.prepare('UPDATE usuarios SET victorias = victorias + 1, xp = xp + 60 WHERE id = ?').run(u.id);
      db.prepare('UPDATE participaciones SET cobrado = ? WHERE partida_id = ? AND usuario_id = ?')
        .run(premio, p.id, u.id);
    }
  });

  db.prepare(`UPDATE partidas SET estado='terminada', premio_pagado=?, ganador_id=?, margen=? WHERE id=?`)
    .run(pagado, gan ? gan.id : null, p.pozo - pagado, p.id);
  res.json({ ok: true, pozo: p.pozo, pagado, margen: p.pozo - pagado });
});

/* ---- Reembolso 3% ---- */
app.post('/api/rake/reclamar', auth, (req, res) => {
  const u = db.prepare('SELECT rake_pool FROM usuarios WHERE id = ?').get(req.userId);
  const monto = Math.floor(u.rake_pool);
  if (monto < 1) return res.status(400).json({ error: 'todavia no acumulas suficiente' });
  db.prepare('UPDATE usuarios SET rake_pool = rake_pool - ? WHERE id = ?').run(monto, req.userId);
  mover(req.userId, 'rake', monto, null, 'Reembolso 3%');
  res.json({ ok: true, monto });
});

/* ---- Tabla semanal ---- */
app.get('/api/semanal', (req, res) => {
  res.json({
    pote: caja.get('pote_semanal'),
    tabla: db.prepare('SELECT usuario, victorias FROM usuarios ORDER BY victorias DESC LIMIT 10').all(),
  });
});

/* ==================== PANEL DE ADMINISTRADOR ==================== */
app.get('/api/admin/resumen', admin, (req, res) => {
  const g = (q) => db.prepare(q).get();
  res.json({
    depositado_total:  g(`SELECT IFNULL(SUM(monto_rd),0) v FROM depositos WHERE estado='acreditado'`).v,
    saldos_jugadores:  g(`SELECT IFNULL(SUM(saldo),0) v FROM usuarios`).v,
    dinero_en_juego:   g(`SELECT IFNULL(SUM(pozo),0) v FROM partidas WHERE estado IN ('esperando','jugando')`).v,
    premios_pagados:   g(`SELECT IFNULL(SUM(premio_pagado),0) v FROM partidas`).v,
    ganancia_neta:     g(`SELECT IFNULL(SUM(margen),0) v FROM partidas WHERE estado='terminada'`).v,
    retiros_pagados:   g(`SELECT IFNULL(SUM(monto),0) v FROM retiros WHERE estado='pagado'`).v,
    retiros_pendientes:g(`SELECT COUNT(*) v FROM retiros WHERE estado='pendiente'`).v,
    retiros_aprobados: g(`SELECT IFNULL(SUM(monto),0) v FROM retiros WHERE estado='aprobado'`).v,
    depositos_pendientes: g(`SELECT COUNT(*) v FROM depositos WHERE estado='pendiente'`).v,
    jugadores_total:   g(`SELECT COUNT(*) v FROM usuarios`).v,
    jugadores_activos: g(`SELECT COUNT(DISTINCT usuario_id) v FROM movimientos
                          WHERE fecha > datetime('now','-1 day')`).v,
    partidas_hoy:      g(`SELECT COUNT(*) v FROM partidas WHERE fecha > datetime('now','-1 day')`).v,
    pote_semanal:      caja.get('pote_semanal'),
  });
});

app.get('/api/admin/retiros', admin, (req, res) => {
  res.json(db.prepare(`SELECT r.*, u.usuario, u.email, u.cedula, u.depositado_total, u.partidas
                       FROM retiros r JOIN usuarios u ON u.id = r.usuario_id
                       ORDER BY (r.estado='pendiente') DESC, r.id DESC LIMIT 100`).all());
});

app.post('/api/admin/retiro/:id', admin, (req, res) => {
  const { estado, comprobante } = req.body || {};
  const r = db.prepare('SELECT * FROM retiros WHERE id = ?').get(req.params.id);
  if (!r || r.estado !== 'pendiente') return res.status(400).json({ error: 'ya fue procesado' });
  if (estado === 'pagado') {
    db.prepare(`UPDATE retiros SET estado='pagado', comprobante=?, fecha_pago=? WHERE id=?`)
      .run(comprobante || '', now(), r.id);
  } else {
    db.prepare(`UPDATE retiros SET estado='rechazado', comprobante=? WHERE id=?`).run(comprobante || '', r.id);
    mover(r.usuario_id, 'retiro', r.monto, `RET-${r.id}`, 'Retiro rechazado - devuelto');
  }
  res.json({ ok: true });
});

app.get('/api/admin/depositos', admin, (req, res) => {
  res.json(db.prepare(`SELECT d.*, u.usuario, u.email FROM depositos d JOIN usuarios u ON u.id = d.usuario_id
                       ORDER BY (d.estado='pendiente') DESC, d.id DESC LIMIT 100`).all());
});

app.post('/api/admin/deposito/:id', admin, (req, res) => {
  const d = db.prepare('SELECT * FROM depositos WHERE id = ?').get(req.params.id);
  if (!d || d.estado !== 'pendiente') return res.status(400).json({ error: 'ya fue procesado' });
  if ((req.body || {}).estado === 'acreditado') {
    db.prepare(`UPDATE depositos SET estado='acreditado' WHERE id=?`).run(d.id);
    db.prepare('UPDATE usuarios SET depositado_total = depositado_total + ? WHERE id = ?')
      .run(d.monto_rd, d.usuario_id);
    mover(d.usuario_id, 'deposito', d.bc_acreditado, d.referencia, `Deposito ${d.metodo}`);
  } else {
    db.prepare(`UPDATE depositos SET estado='rechazado' WHERE id=?`).run(d.id);
  }
  res.json({ ok: true });
});

/* ============ LOTE DE PAGOS (tu rutina diaria de 2 minutos) ============
   1. Bajas el archivo de pagos aprobados
   2. Lo subes a tu banco (transferencia masiva) o pagas por tu via
   3. Marcas el lote como pagado — un solo click                        */

// Ver lo que el sistema aprobo y esta listo para pagar
app.get('/api/admin/lote', admin, (req, res) => {
  const filas = db.prepare(`SELECT r.*, u.usuario, u.email, u.cedula
    FROM retiros r JOIN usuarios u ON u.id = r.usuario_id
    WHERE r.estado = 'aprobado' ORDER BY r.id`).all();
  const total = filas.reduce((a, f) => a + f.monto, 0);
  res.json({ cantidad: filas.length, total, pagos: filas });
});

// Descargar el lote como CSV listo para el banco
app.get('/api/admin/lote/csv', admin, (req, res) => {
  const filas = db.prepare(`SELECT r.*, u.usuario FROM retiros r
    JOIN usuarios u ON u.id = r.usuario_id WHERE r.estado = 'aprobado' ORDER BY r.id`).all();
  const out = ['codigo,jugador,metodo,monto,banco,cuenta,titular,cedula,telefono,pais'];
  filas.forEach(f => {
    let d = {};
    try { d = JSON.parse(f.datos); } catch (e) {}
    const g = (...ks) => { for (const k of ks) { const hit = Object.keys(d).find(x => x.toLowerCase().includes(k)); if (hit) return String(d[hit]).replace(/,/g, ' '); } return ''; };
    out.push([`CB-${f.id}`, f.usuario, f.metodo, Math.round(f.monto),
      g('banco'), g('cuenta'), g('titular', 'nombre'), g('cedula', 'documento'),
      g('telefono', 'whatsapp'), g('pais')].join(','));
  });
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename=pagos-${new Date().toISOString().slice(0,10)}.csv`);
  res.send(out.join('\n'));
});

// Marcar TODO el lote como pagado de una vez
app.post('/api/admin/lote/pagado', admin, (req, res) => {
  const ref = (req.body || {}).referencia || 'lote ' + new Date().toISOString().slice(0, 10);
  const filas = db.prepare(`SELECT id FROM retiros WHERE estado = 'aprobado'`).all();
  const upd = db.prepare(`UPDATE retiros SET estado='pagado', comprobante=?, fecha_pago=? WHERE id=?`);
  const tx = db.transaction(() => filas.forEach(f => upd.run(ref, now(), f.id)));
  tx();
  res.json({ ok: true, pagados: filas.length });
});

// Encender / apagar la aprobacion automatica y ver sus reglas
app.get('/api/admin/auto', admin, (req, res) => res.json(AUTO));
app.post('/api/admin/auto', admin, (req, res) => {
  const b = req.body || {};
  ['activo','montoMax','porDia','totalDia','horasCuenta','minPartidas','esperaDeposito'].forEach(k => {
    if (b[k] !== undefined) AUTO[k] = b[k];
  });
  res.json(AUTO);
});

/* ============ ACTIVIDAD EN VIVO (publica, para el lobby) ============
   Solo datos REALES: partidas terminadas, premios pagados y gente activa.
   Nunca inventamos jugadores ni ganancias. */
app.get('/api/actividad', (req, res) => {
  const enmascarar = (u) => u ? (u.length <= 3 ? u : u.slice(0, 3) + '•'.repeat(Math.min(4, u.length - 3))) : '—';

  // ultimos movimientos relevantes
  const movs = db.prepare(`
    SELECT m.tipo, m.monto, m.fecha, u.usuario
    FROM movimientos m JOIN usuarios u ON u.id = m.usuario_id
    WHERE m.tipo IN ('premio','entrada','deposito','retiro')
    ORDER BY m.id DESC LIMIT 30`).all();

  const eventos = movs.map(m => ({
    jugador: enmascarar(m.usuario),
    tipo: m.tipo,
    monto: Math.abs(Math.round(m.monto)),
    ganancia: m.monto > 0,
    fecha: m.fecha,
  }));

  const g = (q) => db.prepare(q).get();
  res.json({
    eventos,
    enLinea: g(`SELECT COUNT(DISTINCT usuario_id) v FROM movimientos
                WHERE fecha > datetime('now','-15 minutes')`).v,
    mesasActivas: g(`SELECT COUNT(*) v FROM partidas WHERE estado IN ('esperando','jugando')`).v,
    enJuego: g(`SELECT IFNULL(SUM(pozo),0) v FROM partidas WHERE estado IN ('esperando','jugando')`).v,
    pagadoHoy: g(`SELECT IFNULL(SUM(premio_pagado),0) v FROM partidas
                  WHERE fecha > datetime('now','-1 day')`).v,
    mayorHoy: g(`SELECT IFNULL(MAX(premio_pagado),0) v FROM partidas
                 WHERE fecha > datetime('now','-1 day')`).v,
    partidasHoy: g(`SELECT COUNT(*) v FROM partidas WHERE fecha > datetime('now','-1 day')`).v,
  });
});

app.get('/api/admin/jugadores', admin, (req, res) => {
  res.json(db.prepare(`SELECT id,usuario,email,saldo,depositado_total,jugado_total,partidas,victorias,bloqueado,creado
                       FROM usuarios ORDER BY depositado_total DESC LIMIT 200`).all());
});

app.post('/api/admin/jugador/:id/bloquear', admin, (req, res) => {
  db.prepare('UPDATE usuarios SET bloqueado = ? WHERE id = ?')
    .run((req.body || {}).bloquear ? 1 : 0, req.params.id);
  res.json({ ok: true });
});

app.get('/api/admin/movimientos', admin, (req, res) => {
  res.json(db.prepare(`SELECT m.*, u.usuario FROM movimientos m JOIN usuarios u ON u.id = m.usuario_id
                       ORDER BY m.id DESC LIMIT 300`).all());
});

// Exportar todo a CSV para tu contabilidad
app.get('/api/admin/exportar', admin, (req, res) => {
  const rows = db.prepare(`SELECT m.id, m.fecha, u.usuario, u.email, m.tipo, m.monto, m.saldo_despues, m.nota
                           FROM movimientos m JOIN usuarios u ON u.id = m.usuario_id ORDER BY m.id`).all();
  const csv = ['id,fecha,usuario,email,tipo,monto,saldo_despues,nota']
    .concat(rows.map(r => [r.id, r.fecha, r.usuario, r.email, r.tipo, r.monto, r.saldo_despues,
      `"${(r.nota || '').replace(/"/g, "'")}"`].join(','))).join('\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename=cashbattle-movimientos.csv');
  res.send(csv);
});

app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'admin.html')));
app.get('/salud', (req, res) => res.json({ ok: true, hora: now() }));

const http = require('http');
const servidor = http.createServer(app);

// ---- Multijugador en vivo: SOLO jugadores reales, sin bots ----
require('./game-server').attach(servidor, db, {
  TIERS, PLAYERS_PER_MATCH, MIN_REAL_PLAYERS, JWT_SECRET, mover, caja, RAKE_PCT, WEEKLY_PCT,
});

servidor.listen(PORT, '0.0.0.0', () => {
  console.log(`CashBattle servidor corriendo en puerto ${PORT}`);
  console.log(`Panel de administrador: ${SITE_URL}/admin`);
});
