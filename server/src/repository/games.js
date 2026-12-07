// crypto.randomInt fournit un tirage uniforme pour les codes de salon.
import crypto from 'node:crypto';

// Sans 0/O ni 1/I/L, pour qu'un code dicté ou recopié ne soit pas ambigu.
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 6;

function randomCode() {
  // On construit un code caractère par caractère pour garder une longueur fixe.
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) {
    code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  }
  return code;
}

// Une partie avec le nom et l'Elo actuel de ses deux joueurs (LEFT JOIN : les
// joueurs sont absents tant que la partie est en attente).
const GAME_SELECT = `
  SELECT g.*,
         w.name AS white_name, w.elo AS white_elo,
         b.name AS black_name, b.elo AS black_elo
  FROM games g
  LEFT JOIN players w ON w.id = g.white_id
  LEFT JOIN players b ON b.id = g.black_id`;

/** Tout le SQL qui concerne les parties et leurs coups. */
export function createGamesRepository(db) {
  // Toutes les requêtes sont préparées au démarrage et paramétrées à l'exécution.
  const insertGame = db.prepare('INSERT INTO games (code, creator_id, fen) VALUES (?, ?, ?)');
  const codeExists = db.prepare('SELECT 1 FROM games WHERE code = ?');
  const selectGame = db.prepare(`${GAME_SELECT} WHERE g.code = ?`);

  // "AND status = 'waiting'" : c'est ce qui rend le code utilisable une seule fois.
  // Si deux personnes rejoignent en même temps, une seule mise à jour touchera la ligne.
  const updateJoin = db.prepare(
    `UPDATE games SET white_id = ?, black_id = ?, status = 'active'
     WHERE code = ? AND status = 'waiting'`,
  );

  const selectMoves = db.prepare(
    `SELECT ply, san, from_square AS "from", to_square AS "to"
     FROM moves WHERE game_code = ? ORDER BY ply`,
  );
  // ON CONFLICT DO NOTHING : un deuxième coup au même rang (clé game_code + ply)
  // n'est pas une erreur SQL, il n'est simplement pas écrit (changes === 0).
  const insertMove = db.prepare(
    `INSERT INTO moves (game_code, ply, san, from_square, to_square) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (game_code, ply) DO NOTHING`,
  );
  const updateFen = db.prepare(`UPDATE games SET fen = ? WHERE code = ? AND status = 'active'`);

  const updateFinish = db.prepare(
    `UPDATE games
     SET status = 'finished', result = ?, end_reason = ?,
         white_elo_before = ?, white_elo_after = ?,
         black_elo_before = ?, black_elo_after = ?,
         finished_at = datetime('now')
     WHERE code = ? AND status = 'active'`,
  );

  const selectHistory = db.prepare(
    `${GAME_SELECT}
     WHERE g.status = 'finished' AND (g.white_id = ? OR g.black_id = ?)
     ORDER BY g.finished_at DESC, g.rowid DESC
     LIMIT ?`,
  );
  // ----- Délai de 60 s d'un joueur déconnecté (récit 9) -----
  // L'heure limite (en millisecondes, comme Date.now()) est gardée en base pour
  // survivre à un redémarrage du serveur. null = pas de délai en cours.
  // Une requête par couleur : le nom d'une colonne ne peut pas être un paramètre « ? ».
  const setDeadlineOf = {
    white: db.prepare(`UPDATE games SET white_disconnect_deadline = ? WHERE code = ? AND status = 'active'`),
    black: db.prepare(`UPDATE games SET black_disconnect_deadline = ? WHERE code = ? AND status = 'active'`),
  };
  const clearDeadlineOf = {
    white: db.prepare('UPDATE games SET white_disconnect_deadline = NULL WHERE code = ?'),
    black: db.prepare('UPDATE games SET black_disconnect_deadline = NULL WHERE code = ?'),
  };
  // Au démarrage : les parties actives qui ont encore un délai en cours.
  const selectDeadlines = db.prepare(
    `SELECT code, white_disconnect_deadline, black_disconnect_deadline
     FROM games
     WHERE status = 'active'
       AND (white_disconnect_deadline IS NOT NULL OR black_disconnect_deadline IS NOT NULL)`,
  );

  return {
    /** Crée une partie en attente et renvoie son code (unique). */
    create(creatorId, fen) {
      // Une collision est extrêmement improbable, mais la boucle la rend impossible.
      let code;
      do {
        code = randomCode();
      } while (codeExists.get(code));
      insertGame.run(code, creatorId, fen);
      return code;
    },

    find(code) {
      // undefined signifie que le code n'existe pas.
      return selectGame.get(code);
    },

    /** Renvoie true si la partie a bien été rejointe (le code était encore libre). */
    join(code, whiteId, blackId) {
      return updateJoin.run(whiteId, blackId, code).changes === 1;
    },

    listMoves(code) {
      // Les coups sont toujours renvoyés dans l'ordre de leur numéro de demi-coup.
      return selectMoves.all(code);
    },

    /**
     * Enregistre un coup et la nouvelle position.
     * ply doit être le rang du nouveau coup : la clé primaire refuse un doublon.
     */
    addMove({ code, ply, san, from, to, fen }) {
      // Le SAN sert à rejouer la partie; les cases servent à afficher le dernier coup.
      // Écriture conditionnelle (« vérifier au moment d'écrire ») : renvoie false si un
      // coup existe déjà à ce rang, ou si la partie n'est plus active. À appeler dans
      // une transaction : si false, la route annule tout (le coup inséré compris).
      if (insertMove.run(code, ply, san, from, to).changes === 0) return false;
      return updateFen.run(fen, code).changes === 1;
    },

    /** Termine la partie et note les classements avant/après. */
    finish({ code, result, reason, white, black }) {
      return (
        updateFinish.run(result, reason, white.before, white.after, black.before, black.after, code)
          .changes === 1
      );
    },

    /** Les parties terminées d'un joueur, la plus récente en premier. */
    history(playerId, limit = 20) {
      return selectHistory.all(playerId, playerId, limit);
    },

    /** Enregistre l'heure limite de retour d'un joueur (color : 'white' ou 'black'). */
    setDeadline(code, color, ms) {
      return setDeadlineOf[color].run(ms, code).changes === 1;
    },

    /** Efface le délai d'un joueur : il est revenu, ou la partie est finie. */
    clearDeadline(code, color) {
      return clearDeadlineOf[color].run(code).changes === 1;
    },

    /** Les délais en cours, pour les relancer après un redémarrage. */
    listDeadlines() {
      return selectDeadlines.all();
    },
  };
}
