// Qui regarde quelle partie en ce moment (récits 8 et 12).
//
// Tout est en mémoire : ce sont les connexions Socket.IO ouvertes. Après un
// redémarrage, la liste est vide et se remplit à nouveau quand les navigateurs
// se reconnectent.
//
// Pour chaque partie, on garde :
//   - players    : id du joueur -> ensemble de ses sockets (un socket par onglet) ;
//   - spectators : ensemble des sockets des spectateurs.
// Un joueur est « en ligne » tant qu'il lui reste au moins un onglet ouvert.

export function createPresence() {
  // code de la partie -> { players: Map(id -> Set(socketId)), spectators: Set(socketId) }
  const games = new Map();

  // La présence d'une partie, créée vide la première fois qu'on en a besoin.
  function gameOf(code) {
    if (!games.has(code)) {
      games.set(code, { players: new Map(), spectators: new Set() });
    }
    return games.get(code);
  }

  // true si le joueur a au moins un onglet ouvert sur cette partie.
  function isOnline(code, playerId) {
    const sockets = games.get(code)?.players.get(playerId);
    return sockets != null && sockets.size > 0;
  }

  // Le nombre de spectateurs de la partie (récit 12).
  function spectatorCount(code) {
    return games.get(code)?.spectators.size ?? 0;
  }

  /**
   * Un socket arrive sur la partie.
   * playerId : l'id du joueur, ou null pour un spectateur.
   * Renvoie { cameBack: true } si c'est le PREMIER onglet du joueur, c'est-à-dire
   * qu'il était hors ligne et qu'il revient (son délai de 60 s doit être annulé).
   */
  function join(code, socketId, playerId) {
    const game = gameOf(code);

    if (playerId == null) {
      game.spectators.add(socketId);
      return { cameBack: false };
    }

    if (!game.players.has(playerId)) game.players.set(playerId, new Set());
    const sockets = game.players.get(playerId);
    const cameBack = sockets.size === 0;
    sockets.add(socketId);
    return { cameBack };
  }

  /**
   * Un socket quitte la partie (onglet fermé, réseau coupé).
   * Renvoie { wentOffline: true } si c'était le DERNIER onglet du joueur :
   * il est maintenant hors ligne et son délai de 60 s doit commencer.
   */
  function leave(code, socketId, playerId) {
    const game = games.get(code);
    if (!game) return { wentOffline: false };

    if (playerId == null) {
      game.spectators.delete(socketId);
      return { wentOffline: false };
    }

    const sockets = game.players.get(playerId);
    if (!sockets) return { wentOffline: false };
    sockets.delete(socketId);
    const wentOffline = sockets.size === 0;
    if (wentOffline) game.players.delete(playerId);
    return { wentOffline };
  }

  /**
   * Ce qu'on envoie aux navigateurs (événement « presence ») :
   *   { white: { online, remainingMs }, black: { online, remainingMs }, spectators }
   * remainingMs : le temps qu'il reste à un joueur déconnecté pour revenir,
   * ou null s'il est en ligne (ou s'il n'a pas de délai en cours).
   * game : la ligne de la partie en base (on y lit les ids et les échéances).
   */
  function snapshot(code, game, now = Date.now()) {
    function playerPresence(color) {
      const playerId = game[`${color}_id`];
      const online = playerId != null && isOnline(code, playerId);
      const deadline = game[`${color}_disconnect_deadline`];

      let remainingMs = null;
      if (!online && deadline != null) remainingMs = Math.max(0, deadline - now);

      return { online, remainingMs };
    }

    return {
      white: playerPresence('white'),
      black: playerPresence('black'),
      spectators: spectatorCount(code),
    };
  }

  return { join, leave, isOnline, spectators: spectatorCount, snapshot };
}
