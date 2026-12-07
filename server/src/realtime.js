// Le temps réel : Socket.IO, branché sur le serveur HTTP de l'API.
//
// Les seuls messages échangés :
//   navigateur → serveur  « game:join »  (code)      rejoindre le salon d'une partie
//   serveur → navigateur  « game:state » (partie)    l'état complet, même forme que GET /api/games/:code
//   serveur → navigateur  « presence »   (présence)  { white: {online, remainingMs}, black: {...}, spectators }
//
// Choix : les coups et l'abandon ne passent PAS par Socket.IO. Ils restent en HTTP
// (POST /moves, /resign), qui contient déjà toutes les vérifications (401, 403, 409,
// 400) et leurs tests. Socket.IO sert seulement à PRÉVENIR : après chaque changement,
// app.js appelle notify(code). Un spectateur n'a donc aucun message pour jouer.
import { Server } from 'socket.io';
import { createCookieSession, readToken } from './cookieSession.js';
import { createGameService, normalizeCode } from './gameService.js';
import { colorOf, opponentOf } from './game.js';
import { createPresence } from './presence.js';

const COLORS = ['white', 'black'];

// Une partie = un salon Socket.IO nommé « game:CODE ».
const ROOM_PREFIX = 'game:';
function roomOf(code) {
  return ROOM_PREFIX + code;
}

// L'id du joueur connecté sur ce socket, ou null (visiteur sans compte).
function playerIdOf(socket) {
  return socket.data.player?.id ?? null;
}

/**
 * Comment compter cette connexion dans la présence :
 * - l'id du joueur s'il joue dans cette partie (ou s'il l'a créée et attend) ;
 * - sinon null = spectateur. Un spectateur connecté à son compte reste donc
 *   un spectateur (récit 12).
 */
function presenceIdOf(game, playerId) {
  if (playerId == null) return null;
  const plays = colorOf(game, playerId) != null || game.creator_id === playerId;
  return plays ? playerId : null;
}

/**
 * httpServer : le serveur renvoyé par app.listen(...).
 * graceMs : le délai pour revenir (60 s ; raccourci dans les tests).
 * Renvoie { io, notify, close }.
 */
export function createRealtime(httpServer, { repo, sessionSecret, graceMs = 60_000 }) {
  const io = new Server(httpServer);
  const service = createGameService(repo);
  const cookieSession = createCookieSession(sessionSecret);
  const presence = createPresence();
  // Les minuteurs des délais en cours. Clé : « CODE:white » ou « CODE:black ».
  const timers = new Map();
  // Pendant l'arrêt du serveur, les déconnexions ne doivent PAS lancer de délai.
  let shuttingDown = false;

  // ---------------------------------------------------------------------------
  // 1. Qui est au bout de la connexion ?
  //    Décidé UNE fois, à l'ouverture, avec le cookie de session envoyé par le
  //    navigateur. Aucun message ne peut le changer ensuite : le serveur ne lit
  //    jamais une identité dans le contenu d'un message.
  // ---------------------------------------------------------------------------
  io.use(async (socket, next) => {
    try {
      const token = await readToken(cookieSession, socket.handshake.headers.cookie);
      // Pas de cookie, cookie falsifié ou session révoquée : null = spectateur.
      socket.data.player = token ? (repo.accounts.findPlayerBySession(token) ?? null) : null;
      next();
    } catch (error) {
      next(error);
    }
  });

  io.on('connection', (socket) => {
    // -------------------------------------------------------------------------
    // 2. Rejoindre le salon d'une partie et recevoir aussitôt son état complet.
    //    C'est aussi ce qui règle la reconnexion (récit 10) : le navigateur
    //    renvoie game:join à chaque connexion et reçoit la partie là où elle en est.
    // -------------------------------------------------------------------------
    socket.on('game:join', (rawCode, ack) => {
      // ack : la réponse facultative attendue par le client. On vérifie son type.
      const reply = typeof ack === 'function' ? ack : () => {};
      const game = repo.games.find(normalizeCode(rawCode));
      const playerId = playerIdOf(socket);

      // Une partie en attente n'est visible que par son créateur (le salon d'attente).
      // Une partie commencée est visible par tout le monde : joueurs et spectateurs.
      if (!game || (game.status === 'waiting' && game.creator_id !== playerId)) {
        return reply({ error: 'Partie introuvable.' });
      }

      socket.join(roomOf(game.code));

      const presenceId = presenceIdOf(game, playerId);
      const { cameBack } = presence.join(game.code, socket.id, presenceId);
      // Le joueur était hors ligne et revient à temps : on annule son délai.
      if (cameBack && presenceId != null) {
        const color = colorOf(game, presenceId);
        if (color) cancelDeadline(game.code, color);
      }

      socket.emit('game:state', service.view(game.code, playerId));
      broadcastPresence(game.code);
      reply({ ok: true });
    });

    // -------------------------------------------------------------------------
    // 3. Le socket se ferme (onglet fermé, page rechargée, réseau coupé).
    //    « disconnecting » plutôt que « disconnect » : socket.rooms est encore rempli.
    // -------------------------------------------------------------------------
    socket.on('disconnecting', () => {
      if (shuttingDown) return;
      for (const room of socket.rooms) {
        if (!room.startsWith(ROOM_PREFIX)) continue; // socket.rooms contient aussi l'id du socket
        const code = room.slice(ROOM_PREFIX.length);
        const game = repo.games.find(code);
        if (!game) continue;

        // Même règle qu'à l'arrivée, sinon un spectateur ne serait jamais décompté.
        const presenceId = presenceIdOf(game, playerIdOf(socket));
        const { wentOffline } = presence.leave(code, socket.id, presenceId);
        // C'était son dernier onglet : le joueur a 60 s pour revenir.
        if (wentOffline) startDeadline(code, presenceId);
        broadcastPresence(code);
      }
    });
  });

  // ---------------------------------------------------------------------------
  // 4. Prévenir tout le salon d'un changement (coup, abandon, arrivée de l'adversaire).
  //    Appelé par app.js. Chaque connexion reçoit SA vue : yourColor dépend de qui regarde.
  // ---------------------------------------------------------------------------
  async function notify(code) {
    const game = repo.games.find(code);
    if (!game) return;
    // Partie finie : plus aucun délai n'a de sens.
    if (game.status === 'finished') clearAllDeadlines(code);

    const sockets = await io.in(roomOf(code)).fetchSockets();
    for (const socket of sockets) {
      socket.emit('game:state', service.view(code, playerIdOf(socket)));
    }
    broadcastPresence(code);
  }

  // Envoie à tout le salon qui est en ligne, les temps restants et le nombre de spectateurs.
  function broadcastPresence(code) {
    const game = repo.games.find(code);
    if (game) io.to(roomOf(code)).emit('presence', presence.snapshot(code, game));
  }

  // ---------------------------------------------------------------------------
  // 5. Le délai de 60 s (récit 9). C'est le SERVEUR qui compte, pas le navigateur.
  //    L'heure limite est écrite en base (elle survit à un redémarrage) ;
  //    un setTimeout en mémoire déclenche la défaite à l'heure prévue.
  // ---------------------------------------------------------------------------

  // Un joueur vient de fermer son dernier onglet.
  function startDeadline(code, playerId) {
    const game = repo.games.find(code);
    const color = game && colorOf(game, playerId);
    // Seulement pendant une partie en cours (pas dans le salon d'attente, pas après la fin).
    if (!game || game.status !== 'active' || !color) return;

    repo.games.setDeadline(code, color, Date.now() + graceMs);
    scheduleExpiry(code, color, graceMs);
    broadcastPresence(code);
  }

  // Le joueur est revenu à temps : on efface son délai et on prévient le salon.
  function cancelDeadline(code, color) {
    stopTimer(code, color);
    repo.games.clearDeadline(code, color);
    broadcastPresence(code);
  }

  // La partie est finie : on efface les délais des deux joueurs.
  function clearAllDeadlines(code) {
    for (const color of COLORS) {
      stopTimer(code, color);
      repo.games.clearDeadline(code, color);
    }
  }

  // Programme la défaite par abandon dans delayMs millisecondes.
  function scheduleExpiry(code, color, delayMs) {
    stopTimer(code, color);
    timers.set(`${code}:${color}`, setTimeout(() => expire(code, color), delayMs));
  }

  function stopTimer(code, color) {
    const key = `${code}:${color}`;
    clearTimeout(timers.get(key));
    timers.delete(key);
  }

  // Le délai est écoulé : le joueur perd par abandon, les deux Elo sont mis à jour.
  function expire(code, color) {
    timers.delete(`${code}:${color}`);
    try {
      repo.transaction(() =>
        service.finish(code, { result: opponentOf(color), reason: 'disconnect' }),
      );
    } catch (error) {
      // 409 : la partie était déjà finie (mat, abandon, ou l'autre délai a expiré
      // avant). Si les deux joueurs sont partis, c'est le premier délai qui gagne.
      if (error.status !== 409) throw error;
    }
    clearAllDeadlines(code);
    notify(code);
  }

  // ---------------------------------------------------------------------------
  // 6. Au démarrage : relancer les délais enregistrés en base avant un redémarrage.
  //    Délai déjà dépassé : on termine la partie tout de suite.
  // ---------------------------------------------------------------------------
  for (const row of repo.games.listDeadlines()) {
    for (const color of COLORS) {
      const endAt = row[`${color}_disconnect_deadline`];
      if (endAt == null) continue;
      const remainingMs = Math.max(0, endAt - Date.now());
      scheduleExpiry(row.code, color, remainingMs);
    }
  }

  return {
    io,
    notify,
    // Arrêt propre (SIGTERM) : on arrête les minuteurs SANS effacer les délais en
    // base, pour qu'ils reprennent au prochain démarrage.
    close() {
      shuttingDown = true;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      return new Promise((resolve) => io.close(resolve));
    },
  };
}
