/* ============================================================
   CASHBATTLE — MULTIJUGADOR EN VIVO (WebSocket)
   Se monta encima de server.js. Aqui NO hay bots: las salas
   solo arrancan con jugadores reales.

   - Cola de espera por mesa (bronce, plata, oro, vip, patron)
   - La sala arranca con MIN_REAL_PLAYERS (3) tras la espera
   - El servidor es el arbitro: valida disparos, vidas y premios
   - 20 actualizaciones por segundo a todos los jugadores
   ============================================================ */

const { WebSocketServer } = require('ws');
const jwt = require('jsonwebtoken');

const TICK_MS = 50;            // 20 veces por segundo
const QUEUE_WAIT_MS = 60000;   // 1 minuto esperando gente
const PROT_MS = 5000;          // proteccion de spawn
const CAMP_MS = 15000;         // anti-campeo
const MAX_HP = 100;

const WEAPONS = {
  rifle:   { dmg: 30, fireMs: 118,  range: 120 },
  pistol:  { dmg: 26, fireMs: 280,  range: 80  },
  shotgun: { dmg: 13, fireMs: 900,  range: 26, pellets: 6 },
  sniper:  { dmg: 95, fireMs: 1300, range: 200 },
  sword:   { dmg: 55, fireMs: 420,  range: 2.5 },
};

function attach(server, db, deps) {
  const { TIERS, PLAYERS_PER_MATCH, MIN_REAL_PLAYERS, JWT_SECRET, mover, caja,
          RAKE_PCT, WEEKLY_PCT } = deps;

  const wss = new WebSocketServer({ server, path: '/ws' });
  const colas = {};   // tier -> [conexiones esperando]
  const salas = new Map();
  let salaId = 1;

  const enviar = (ws, tipo, data) => {
    if (ws.readyState === 1) ws.send(JSON.stringify({ tipo, ...data }));
  };
  const aTodos = (sala, tipo, data) => sala.jugadores.forEach(j => enviar(j.ws, tipo, data));

  /* ---------- CONEXION ---------- */
  wss.on('connection', (ws) => {
    ws.autenticado = false;
    ws.on('message', (raw) => {
      let m; try { m = JSON.parse(raw); } catch { return; }

      if (m.tipo === 'auth') {
        try {
          const id = jwt.verify(m.token, JWT_SECRET).id;
          const u = db.prepare('SELECT id, usuario, saldo, bloqueado FROM usuarios WHERE id = ?').get(id);
          if (!u || u.bloqueado) return enviar(ws, 'error', { msg: 'cuenta no valida' });
          ws.usuarioId = u.id; ws.usuario = u.usuario; ws.autenticado = true;
          enviar(ws, 'auth_ok', { usuario: u.usuario, saldo: u.saldo });
        } catch { enviar(ws, 'error', { msg: 'sesion invalida' }); }
        return;
      }
      if (!ws.autenticado) return;

      switch (m.tipo) {
        case 'buscar':        entrarCola(ws, m.tier); break;
        case 'cancelar':      salirCola(ws); break;
        case 'crear_privada': crearPrivada(ws, m); break;
        case 'entrar_privada':entrarPrivada(ws, m.codigo); break;
        case 'salir_privada': salirPrivada(ws); break;
        case 'empezar_privada': empezarPrivada(ws); break;
        case 'fin_privada':     reportarFinPrivada(ws, m.ganador); break;
        case 'estado':        moverJugador(ws, m); break;
        case 'disparo':       procesarDisparo(ws, m); break;
      }
    });
    ws.on('close', () => { salirCola(ws); salirPrivada(ws); sacarDeSala(ws); });
  });

  /* ================= SALAS PRIVADAS (jugar con amigos) ================= */
  const privadas = new Map();   // codigo -> sala
  const LETRAS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';  // sin I, O, 0, 1

  function nuevoCodigo() {
    let c;
    do { c = ''; for (let i = 0; i < 5; i++) c += LETRAS[Math.floor(Math.random() * LETRAS.length)]; }
    while (privadas.has(c));
    return c;
  }

  function infoPrivada(p) {
    return {
      codigo: p.codigo, juego: p.juego, formato: p.formato, cupo: p.cupo,
      apuesta: p.apuesta, anfitrion: p.anfitrion,
      jugadores: p.jugadores.map(j => j.usuario),
      completa: p.jugadores.length >= p.cupo,
    };
  }
  const avisarPrivada = (p) => p.jugadores.forEach(j => enviar(j.ws, 'privada', infoPrivada(p)));

  function crearPrivada(ws, m) {
    const cupo = parseInt(m.cupo, 10);
    const apuesta = parseInt(m.apuesta, 10);
    if (!cupo || cupo < 2 || cupo > 10) return enviar(ws, 'error', { msg: 'cupo invalido' });
    if (!apuesta || apuesta < 10) return enviar(ws, 'error', { msg: 'apuesta invalida' });
    const u = db.prepare('SELECT saldo FROM usuarios WHERE id = ?').get(ws.usuarioId);
    if (u.saldo < apuesta) return enviar(ws, 'error', { msg: 'saldo insuficiente' });

    salirPrivada(ws);
    const p = {
      codigo: nuevoCodigo(), juego: m.juego || 'shooter', formato: m.formato || '',
      cupo, apuesta, anfitrion: ws.usuario, jugadores: [{ ws, usuarioId: ws.usuarioId, usuario: ws.usuario }],
      creada: Date.now(), arrancada: false,
    };
    privadas.set(p.codigo, p);
    ws.privada = p;
    enviar(ws, 'privada_creada', infoPrivada(p));
  }

  function entrarPrivada(ws, codigo) {
    const p = privadas.get(String(codigo || '').toUpperCase());
    if (!p) return enviar(ws, 'error', { msg: 'Ese codigo no existe o la sala ya cerro' });
    if (p.arrancada) return enviar(ws, 'error', { msg: 'La partida ya empezo' });
    if (p.jugadores.length >= p.cupo) return enviar(ws, 'error', { msg: 'La sala esta llena' });
    if (p.jugadores.some(j => j.usuarioId === ws.usuarioId)) return enviar(ws, 'privada', infoPrivada(p));
    const u = db.prepare('SELECT saldo FROM usuarios WHERE id = ?').get(ws.usuarioId);
    if (u.saldo < p.apuesta) return enviar(ws, 'error', { msg: `Necesitas ${p.apuesta} BC para entrar` });

    salirPrivada(ws);
    p.jugadores.push({ ws, usuarioId: ws.usuarioId, usuario: ws.usuario });
    ws.privada = p;
    avisarPrivada(p);
  }

  function salirPrivada(ws) {
    const p = ws.privada;
    if (!p) return;
    ws.privada = null;
    const i = p.jugadores.findIndex(j => j.ws === ws);
    if (i >= 0) p.jugadores.splice(i, 1);
    if (!p.jugadores.length || p.anfitrion === ws.usuario) {
      // si se va el anfitrion, la sala se cierra y nadie pierde dinero (aun no se cobro)
      p.jugadores.forEach(j => { j.ws.privada = null; enviar(j.ws, 'privada_cerrada', { msg: 'El anfitrion cerro la sala' }); });
      privadas.delete(p.codigo);
    } else if (!p.arrancada) {
      avisarPrivada(p);
    }
  }

  function empezarPrivada(ws) {
    const p = ws.privada;
    if (!p) return enviar(ws, 'error', { msg: 'no estas en una sala' });
    if (p.anfitrion !== ws.usuario) return enviar(ws, 'error', { msg: 'solo el anfitrion empieza la partida' });
    if (p.jugadores.length < 2) return enviar(ws, 'error', { msg: 'faltan jugadores' });
    if (p.arrancada) return;

    // cobrar a todos; si a alguno no le alcanza, se devuelve a los que ya pagaron
    const cobrados = [];
    for (const j of p.jugadores) {
      const u = db.prepare('SELECT saldo FROM usuarios WHERE id = ?').get(j.usuarioId);
      if (u.saldo < p.apuesta) {
        cobrados.forEach(c => mover(c.usuarioId, 'entrada', p.apuesta, null, 'Devolucion sala privada'));
        return p.jugadores.forEach(x => enviar(x.ws, 'error', { msg: `${j.usuario} no tiene saldo suficiente` }));
      }
      mover(j.usuarioId, 'entrada', -p.apuesta, `PRIV-${p.codigo}`, `Sala privada ${p.codigo}`);
      db.prepare('UPDATE usuarios SET jugado_total = jugado_total + ? WHERE id = ?').run(p.apuesta, j.usuarioId);
      cobrados.push(j);
    }

    p.arrancada = true;
    const pozo = p.apuesta * p.jugadores.length;
    const premio = Math.round(pozo * 0.85);   // 15% para la casa
    const r = db.prepare(`INSERT INTO partidas (tier, entrada, jugadores, pozo, estado, fecha)
                          VALUES (?,?,?,?,'jugando',?)`)
      .run('privada', p.apuesta, p.jugadores.length, pozo, new Date().toISOString());
    p.partidaId = r.lastInsertRowid;
    p.premio = premio;
    p.jugadores.forEach(j =>
      db.prepare('INSERT INTO participaciones (partida_id, usuario_id) VALUES (?,?)').run(p.partidaId, j.usuarioId));

    p.jugadores.forEach(j => enviar(j.ws, 'privada_empezo', {
      codigo: p.codigo, juego: p.juego, formato: p.formato, pozo, premio,
      jugadores: p.jugadores.map(x => x.usuario),
    }));
    console.log(`Sala privada ${p.codigo} arranco: ${p.jugadores.length} jugadores, pozo ${pozo}`);
  }

  // Resultado de una sala privada: paga al ganador
  function terminarPrivada(codigo, ganadorUsuario) {
    const p = privadas.get(codigo);
    if (!p || !p.arrancada) return;
    const g = p.jugadores.find(j => j.usuario === ganadorUsuario);
    if (g) {
      mover(g.usuarioId, 'premio', p.premio, `PRIV-${p.codigo}`, `Gano sala privada ${p.codigo}`);
      db.prepare('UPDATE usuarios SET victorias = victorias + 1 WHERE id = ?').run(g.usuarioId);
    }
    db.prepare(`UPDATE partidas SET estado='terminada', premio_pagado=?, ganador_id=?, margen=? WHERE id=?`)
      .run(g ? p.premio : 0, g ? g.usuarioId : null,
           (p.apuesta * p.jugadores.length) - (g ? p.premio : 0), p.partidaId);
    p.jugadores.forEach(j => { j.ws.privada = null; enviar(j.ws, 'privada_fin', { ganador: ganadorUsuario, premio: p.premio }); });
    privadas.delete(codigo);
  }

  // El anfitrion reporta quien gano (juegos de mesa: domino, parchis, bingo)
  function reportarFinPrivada(ws, ganador) {
    const p = ws.privada;
    if (!p || !p.arrancada) return;
    if (p.anfitrion !== ws.usuario) return enviar(ws, 'error', { msg: 'solo el anfitrion reporta el resultado' });
    if (!p.jugadores.some(j => j.usuario === ganador)) return enviar(ws, 'error', { msg: 'ese jugador no esta en la sala' });
    terminarPrivada(p.codigo, ganador);
  }

  // limpieza: salas privadas abandonadas mas de 30 minutos
  setInterval(() => {
    const ahora = Date.now();
    privadas.forEach((p, c) => {
      if (!p.arrancada && ahora - p.creada > 30 * 60 * 1000) {
        p.jugadores.forEach(j => { j.ws.privada = null; enviar(j.ws, 'privada_cerrada', { msg: 'Sala expirada' }); });
        privadas.delete(c);
      }
    });
  }, 60000);

  /* ---------- COLA DE ESPERA (SOLO REALES) ---------- */
  function entrarCola(ws, tierId) {
    const tier = TIERS[tierId];
    if (!tier) return enviar(ws, 'error', { msg: 'mesa invalida' });
    const u = db.prepare('SELECT saldo FROM usuarios WHERE id = ?').get(ws.usuarioId);
    if (u.saldo < tier.entry) return enviar(ws, 'error', { msg: 'saldo insuficiente' });

    salirCola(ws);
    ws.tier = tierId;
    colas[tierId] = colas[tierId] || [];
    if (colas[tierId].some(c => c.usuarioId === ws.usuarioId))
      return enviar(ws, 'error', { msg: 'ya estas en cola' });

    // cobra la entrada al entrar en cola (se devuelve si no se completa)
    try { mover(ws.usuarioId, 'entrada', -tier.entry, null, `Entrada ${tier.name}`); }
    catch { return enviar(ws, 'error', { msg: 'no se pudo cobrar la entrada' }); }
    db.prepare('UPDATE usuarios SET jugado_total = jugado_total + ?, rake_pool = rake_pool + ? WHERE id = ?')
      .run(tier.entry, tier.entry * RAKE_PCT, ws.usuarioId);
    caja.add('pote_semanal', tier.entry * WEEKLY_PCT);

    ws.enCola = true; ws.entroCola = Date.now();
    colas[tierId].push(ws);
    avisarCola(tierId);

    if (colas[tierId].length >= PLAYERS_PER_MATCH) arrancarSala(tierId);
  }

  function avisarCola(tierId) {
    const c = colas[tierId] || [];
    c.forEach(ws => enviar(ws, 'cola', {
      enCola: c.length,
      necesarios: MIN_REAL_PLAYERS,
      max: PLAYERS_PER_MATCH,
      lista: c.map(x => x.usuario),
      segundos: Math.max(0, Math.ceil((QUEUE_WAIT_MS - (Date.now() - ws.entroCola)) / 1000)),
    }));
  }

  function salirCola(ws) {
    if (!ws.enCola || !ws.tier) return;
    const c = colas[ws.tier] || [];
    const i = c.indexOf(ws);
    if (i >= 0) {
      c.splice(i, 1);
      const tier = TIERS[ws.tier];
      // devuelve la entrada completa
      mover(ws.usuarioId, 'entrada', tier.entry, null, 'Entrada devuelta (salio de cola)');
      db.prepare('UPDATE usuarios SET jugado_total = jugado_total - ?, rake_pool = rake_pool - ? WHERE id = ?')
        .run(tier.entry, tier.entry * RAKE_PCT, ws.usuarioId);
      caja.add('pote_semanal', -tier.entry * WEEKLY_PCT);
      avisarCola(ws.tier);
    }
    ws.enCola = false;
  }

  // cada segundo: si ya paso la espera y hay minimo de gente, arranca. Si no, devuelve.
  setInterval(() => {
    Object.keys(colas).forEach(tierId => {
      const c = colas[tierId];
      if (!c || !c.length) return;
      avisarCola(tierId);
      const espero = Date.now() - c[0].entroCola;
      if (espero >= QUEUE_WAIT_MS) {
        if (c.length >= MIN_REAL_PLAYERS) arrancarSala(tierId);
        else {
          // NO hay bots: se devuelve el dinero y se avisa
          [...c].forEach(ws => {
            enviar(ws, 'sin_sala', { msg: 'No se completo la sala. Tu entrada fue devuelta.' });
            salirCola(ws);
          });
        }
      }
    });
  }, 1000);

  /* ---------- SALA ---------- */
  const SPAWNS = [
    { x: 0, z: 27 }, { x: 25.7, z: 8.3 }, { x: 15.9, z: -21.8 },
    { x: -15.9, z: -21.8 }, { x: -25.7, z: 8.3 },
  ];

  function arrancarSala(tierId) {
    const c = colas[tierId];
    const grupo = c.splice(0, PLAYERS_PER_MATCH);
    if (grupo.length < MIN_REAL_PLAYERS) { c.unshift(...grupo); return; }

    const tier = TIERS[tierId];
    const pozo = tier.entry * grupo.length;
    const r = db.prepare(`INSERT INTO partidas (tier, entrada, jugadores, pozo, estado, fecha)
                          VALUES (?,?,?,?,'jugando',?)`)
      .run(tierId, tier.entry, grupo.length, pozo, new Date().toISOString());

    const sala = {
      id: salaId++, partidaId: r.lastInsertRowid, tier: tierId, entrada: tier.entry,
      pagoBaja: tier.kill, pozo, inicio: Date.now() + 3000, terminada: false, jugadores: [],
    };

    grupo.forEach((ws, i) => {
      ws.enCola = false;
      const sp = SPAWNS[i % SPAWNS.length];
      const j = {
        ws, usuarioId: ws.usuarioId, usuario: ws.usuario,
        x: sp.x, y: 1.7, z: sp.z, yaw: 0, pitch: 0, stance: 0,
        hp: MAX_HP, vivo: true, bajas: 0, arma: 'rifle',
        prot: sala.inicio + PROT_MS, spawnX: sp.x, spawnZ: sp.z, salioSpawn: false,
        ultimoDisparo: 0, muertoEn: 0, matadoPor: null,
      };
      ws.sala = sala; ws.jugador = j;
      sala.jugadores.push(j);
      db.prepare('INSERT INTO participaciones (partida_id, usuario_id) VALUES (?,?)')
        .run(sala.partidaId, ws.usuarioId);
    });

    salas.set(sala.id, sala);
    aTodos(sala, 'sala_lista', {
      salaId: sala.id, tier: tierId, pozo, pagoBaja: tier.kill,
      empiezaEn: 3000, protMs: PROT_MS,
      jugadores: sala.jugadores.map((j, i) => ({ usuario: j.usuario, spawn: i })),
    });
    avisarCola(tierId);
  }

  function moverJugador(ws, m) {
    const j = ws.jugador; if (!j || !j.vivo || !ws.sala || ws.sala.terminada) return;
    // validacion basica anti-teletransporte
    const salto = Math.hypot(m.x - j.x, m.z - j.z);
    if (salto > 6) return;  // mas de 6m en 50ms = imposible
    j.x = m.x; j.y = m.y; j.z = m.z; j.yaw = m.yaw; j.pitch = m.pitch;
    j.stance = m.stance || 0; j.arma = m.arma || 'rifle';
    if (!j.salioSpawn && Math.hypot(j.x - j.spawnX, j.z - j.spawnZ) > 6.5) j.salioSpawn = true;
  }

  /* ---------- DISPAROS: el servidor decide ---------- */
  function procesarDisparo(ws, m) {
    const sala = ws.sala, atacante = ws.jugador;
    if (!sala || sala.terminada || !atacante || !atacante.vivo) return;
    const ahora = Date.now();
    if (ahora < sala.inicio) return;

    const w = WEAPONS[atacante.arma] || WEAPONS.rifle;
    if (ahora - atacante.ultimoDisparo < w.fireMs * 0.85) return;  // anti rapid-fire
    atacante.ultimoDisparo = ahora;
    aTodos(sala, 'disparo', { usuario: atacante.usuario, arma: atacante.arma });

    if (!m.objetivo) return;
    const victima = sala.jugadores.find(j => j.usuario === m.objetivo && j.vivo);
    if (!victima) return;
    if (ahora < victima.prot || ahora < atacante.prot) return;

    // el servidor confirma la distancia (el cliente no decide nada)
    const d = Math.hypot(victima.x - atacante.x, victima.z - atacante.z);
    if (d > w.range) return;

    const dmg = m.headshot ? w.dmg * 1.8 : w.dmg;
    victima.hp -= dmg;
    aTodos(sala, 'golpe', { de: atacante.usuario, a: victima.usuario, dmg: Math.round(dmg), hp: Math.max(0, victima.hp) });

    if (victima.hp <= 0) {
      victima.vivo = false; victima.muertoEn = ahora; victima.matadoPor = atacante.usuario;
      atacante.bajas++;
      aTodos(sala, 'eliminado', {
        victima: victima.usuario, asesino: atacante.usuario,
        bajasAsesino: atacante.bajas, vivos: sala.jugadores.filter(j => j.vivo).length,
        x: victima.x, z: victima.z,
      });
      revisarFin(sala);
    }
  }

  function sacarDeSala(ws) {
    const sala = ws.sala, j = ws.jugador;
    if (!sala || !j || sala.terminada) return;
    if (j.vivo) {   // se desconecto: cuenta como eliminado
      j.vivo = false; j.muertoEn = Date.now();
      aTodos(sala, 'eliminado', { victima: j.usuario, asesino: null,
        vivos: sala.jugadores.filter(x => x.vivo).length, x: j.x, z: j.z });
      revisarFin(sala);
    }
  }

  /* ---------- FIN DE PARTIDA: solo el ganador cobra sus bajas ---------- */
  function revisarFin(sala) {
    const vivos = sala.jugadores.filter(j => j.vivo);
    if (vivos.length > 1 || sala.terminada) return;
    sala.terminada = true;
    const g = vivos[0] || null;
    let pagado = 0;

    // orden de eliminacion -> posiciones
    const muertos = sala.jugadores.filter(j => !j.vivo).sort((a, b) => b.muertoEn - a.muertoEn);
    const orden = (g ? [g] : []).concat(muertos);

    sala.jugadores.forEach(j => {
      const pos = orden.indexOf(j) + 1;
      db.prepare(`UPDATE participaciones SET bajas = ?, posicion = ? WHERE partida_id = ? AND usuario_id = ?`)
        .run(j.bajas, pos, sala.partidaId, j.usuarioId);
      db.prepare('UPDATE usuarios SET partidas = partidas + 1, bajas = bajas + ?, xp = xp + ? WHERE id = ?')
        .run(j.bajas, 20 + j.bajas * 10, j.usuarioId);
      if (g && j === g) {
        const premio = j.bajas * sala.pagoBaja;
        if (premio > 0) { mover(j.usuarioId, 'premio', premio, `P-${sala.partidaId}`, 'Premio partida'); pagado += premio; }
        db.prepare('UPDATE usuarios SET victorias = victorias + 1, xp = xp + 60 WHERE id = ?').run(j.usuarioId);
        db.prepare('UPDATE participaciones SET cobrado = ? WHERE partida_id = ? AND usuario_id = ?')
          .run(premio, sala.partidaId, j.usuarioId);
      }
    });

    db.prepare(`UPDATE partidas SET estado='terminada', premio_pagado=?, ganador_id=?, margen=? WHERE id=?`)
      .run(pagado, g ? g.usuarioId : null, sala.pozo - pagado, sala.partidaId);

    aTodos(sala, 'fin', {
      ganador: g ? g.usuario : null,
      premio: pagado,
      tabla: orden.map((j, i) => ({ pos: i + 1, usuario: j.usuario, bajas: j.bajas,
        cobrado: (g && j === g) ? pagado : 0 })),
    });
    sala.jugadores.forEach(j => {
      const s = db.prepare('SELECT saldo FROM usuarios WHERE id = ?').get(j.usuarioId);
      enviar(j.ws, 'saldo', { saldo: s.saldo });
      j.ws.sala = null; j.ws.jugador = null;
    });
    salas.delete(sala.id);
  }

  /* ---------- TICK: 20 veces por segundo a todos ---------- */
  setInterval(() => {
    const ahora = Date.now();
    salas.forEach(sala => {
      if (sala.terminada) return;
      // anti-campeo: 15s dentro de tu spawn = eliminado
      if (ahora > sala.inicio + CAMP_MS) {
        sala.jugadores.forEach(j => {
          if (j.vivo && !j.salioSpawn) {
            j.vivo = false; j.muertoEn = ahora;
            enviar(j.ws, 'expulsado', { motivo: 'anti-campeo' });
            aTodos(sala, 'eliminado', { victima: j.usuario, asesino: null,
              vivos: sala.jugadores.filter(x => x.vivo).length, x: j.x, z: j.z });
          }
        });
        revisarFin(sala);
      }
      aTodos(sala, 'mundo', {
        t: ahora,
        jugadores: sala.jugadores.map(j => ({
          u: j.usuario, x: +j.x.toFixed(2), y: +j.y.toFixed(2), z: +j.z.toFixed(2),
          yaw: +j.yaw.toFixed(2), st: j.stance, hp: Math.max(0, Math.round(j.hp)),
          v: j.vivo ? 1 : 0, k: j.bajas, p: ahora < j.prot ? 1 : 0, a: j.arma,
        })),
      });
    });
  }, TICK_MS);

  console.log('Multijugador en vivo activo en /ws — solo jugadores reales');
  console.log('Salas privadas (jugar con amigos) activas');
  return { wss, terminarPrivada };
}

module.exports = { attach };
