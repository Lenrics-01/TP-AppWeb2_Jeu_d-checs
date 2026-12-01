import express from 'express';
import { loadPlayer, requireAuth } from './session.js';
import { START_FEN, replay, turnColor, tryMove, outcome, colorOf, opponentOf } from './game.js';
import { createGameService, normalizeCode } from './gameService.js';

/**
 * Construit l'application Express. Toutes les dépendances sont passées en paramètre
 * (base, client GitHub, hasard) : les tests peuvent ainsi fournir une base en mémoire,
 * un faux GitHub et un tirage des couleurs prévisible.
 * notify(code) : prévient en direct les navigateurs qui regardent la partie (realtime.js).
 */
export function createApp({ repo, github, devLogin = false, random = Math.random, notify = () => {} }) {
  // view (ce que le client reçoit) et finish (fin de partie + Elo), partagés avec le temps réel.
  const service = createGameService(repo);
  // express() crée le routeur auquel seront attachés middleware et endpoints.
  const app = express();
  // Le parseur JSON remplit req.body avant l'exécution des routes POST.
  app.use(express.json());
  // Ce middleware rend req.player disponible partout, même pour les routes publiques.
  app.use(loadPlayer(repo));

  // Endpoint simple utilisé pour vérifier que l'API répond.
  app.get('/api/health', (req, res) => res.json({ ok: true }));

  // ---------------------------------------------------------------- Connexion

  // Récit 1 : je me connecte (GitHub) et j'obtiens un nom et un Elo (1000 la première fois).
  app.post('/api/auth/github', async (req, res) => {
    // Le code OAuth est le seul élément attendu du navigateur à cette étape.
    const { code, redirectUri } = req.body ?? {};
    if (typeof code !== 'string' || !code) {
      return res.status(400).json({ error: 'Code GitHub manquant.' });
    }
    let profile;
    try {
      profile = await github.exchangeCode(code, redirectUri);
    } catch {
      return res.status(401).json({ error: 'La connexion avec GitHub a échoué.' });
    }
    // Le profil GitHub devient un joueur local, créé ou mis à jour.
    const player = repo.accounts.upsertFromGithub(profile);
    // Une session locale est indépendante du token d'accès GitHub.
    const token = repo.accounts.createSession(player.id);
    res.status(201).json({ token, player });
  });

  // Connexion sans GitHub, pour tester à deux sur un seul poste. Désactivée par
  // défaut : la route n'existe que si DEV_LOGIN=true. Jamais en production.
  if (devLogin) {
    app.post('/api/auth/dev', (req, res) => {
      const name = String(req.body?.name ?? '').trim();
      if (!name) return res.status(400).json({ error: 'Nom manquant.' });
      const player = repo.accounts.upsertFromGithub({ githubId: `dev:${name}`, name });
      const token = repo.accounts.createSession(player.id);
      res.status(201).json({ token, player });
    });
  }

  app.post('/api/auth/logout', requireAuth, (req, res) => {
    repo.accounts.deleteSession(req.token);
    res.status(204).end();
  });

  app.get('/api/me', requireAuth, (req, res) => res.json(req.player));

  // Récit 6 : l'historique de mes parties terminées.
  app.get('/api/me/games', requireAuth, (req, res) => {
    // Le repository renvoie les parties; historyEntry les adapte au point de vue courant.
    const games = repo.games.history(req.player.id);
    res.json(games.map((game) => historyEntry(game, req.player.id)));
  });

  app.get('/api/leaderboard', (req, res) => res.json(repo.accounts.leaderboard(10)));

  // ------------------------------------------------------------ Partie privée

  // Récit 2 : je crée une partie privée et je reçois un code.
  app.post('/api/games', requireAuth, (req, res) => {
    // La FEN initiale est la même pour chaque nouvelle partie.
    const code = repo.games.create(req.player.id, START_FEN);
    res.status(201).json({ code });
  });

  // Récit 3 : j'entre un code et je rejoins la partie.
  app.post('/api/games/join', requireAuth, (req, res) => {
    // normalizeCode permet aux joueurs de saisir le code en minuscules ou avec des espaces.
    const code = normalizeCode(req.body?.code);
    const game = code && repo.games.find(code);
    if (!game) {
      return res.status(404).json({ error: 'Ce code ne correspond à aucune partie.' });
    }
    if (game.status !== 'waiting') {
      return res.status(409).json({ error: 'Ce code a déjà été utilisé.' });
    }
    if (game.creator_id === req.player.id) {
      return res.status(400).json({ error: 'Vous ne pouvez pas jouer contre vous-même.' });
    }
    // Les couleurs sont tirées au sort au moment où l'adversaire rejoint.
    // Le hasard est injecté pour que les tests puissent vérifier les deux couleurs.
    const creatorIsWhite = random() < 0.5;
    const whiteId = creatorIsWhite ? game.creator_id : req.player.id;
    const blackId = creatorIsWhite ? req.player.id : game.creator_id;
    if (!repo.games.join(code, whiteId, blackId)) {
      // Quelqu'un d'autre a utilisé le code entre la lecture et l'écriture.
      return res.status(409).json({ error: 'Ce code a déjà été utilisé.' });
    }
    // Le créateur attend dans le salon : il apprend en direct que la partie commence.
    notify(code);
    res.json(service.view(code, req.player.id));
  });

  // L'état d'une partie, pour le premier affichage (rendu serveur). Ensuite, les
  // changements arrivent par Socket.IO.
  // Récit 11 : lisible SANS compte, pour un spectateur. Seulement lire : les routes
  // qui écrivent (/moves, /resign) gardent requireAuth et le contrôle 403.
  app.get('/api/games/:code', (req, res) => {
    const game = repo.games.find(normalizeCode(req.params.code));
    const playerId = req.player?.id ?? null;
    // Une partie en attente n'est visible que par son créateur (le salon d'attente).
    if (!game || (game.status === 'waiting' && game.creator_id !== playerId)) {
      return res.status(404).json({ error: 'Partie introuvable.' });
    }
    // yourColor vaut null pour un spectateur.
    res.json(service.view(game.code, playerId));
  });

  // ------------------------------------------------------------------- Coups

  // Récit 4 : je joue un coup quand c'est mon tour.
  // Refusé : coup illégal (400), hors tour (409), partie terminée ou pas commencée (409).
  app.post('/api/games/:code/moves', requireAuth, (req, res) => {
    // La route suit toujours: trouver la partie, vérifier son état, vérifier le tour,
    // valider le déplacement, puis enregistrer le résultat.
    const game = loadGameFor(req, res);
    if (!game) return;
    if (!requireActive(game, res)) return;

    // Le client envoie les cases en notation algébrique, par exemple e2 vers e4.
    // ply (facultatif) : le nombre de coups de la position que le joueur voyait.
    const { from, to, promotion, ply } = req.body ?? {};
    if (
      !isSquare(from) ||
      !isSquare(to) ||
      (promotion != null && !/^[qrbn]$/.test(promotion)) ||
      (ply != null && !Number.isInteger(ply))
    ) {
      return res.status(400).json({ error: 'Coup mal formé.' });
    }

    const moves = repo.games.listMoves(game.code);
    // Concurrence, état attendu : le coup a été choisi sur une position qui a changé
    // depuis (par exemple un deuxième onglet resté en retard). Valide, mais périmé : 409.
    if (ply != null && ply !== moves.length) {
      return res.status(409).json({ error: 'La position a changé : un autre coup a été joué.' });
    }
    const chess = replay(moves.map((m) => m.san));
    if (turnColor(chess) !== colorOf(game, req.player.id)) {
      return res.status(409).json({ error: "Ce n'est pas votre tour." });
    }
    const move = tryMove(chess, { from, to, promotion: promotion ?? undefined });
    if (!move) {
      return res.status(400).json({ error: 'Coup illégal.' });
    }

    const end = outcome(chess);
    // Le coup et, s'il termine la partie, le résultat et les nouveaux Elo :
    // tout est écrit ensemble ou rien ne l'est.
    repo.transaction(() => {
      const written = repo.games.addMove({
        code: game.code,
        ply: moves.length + 1,
        san: move.san,
        from: move.from,
        to: move.to,
        fen: chess.fen(),
      });
      // Concurrence, écriture conditionnelle : la base a refusé (un coup déjà joué à ce
      // rang, ou la partie finie entre la lecture et l'écriture). L'erreur annule la
      // transaction ; le middleware d'erreur répond 409.
      if (!written) {
        throw Object.assign(new Error('La position a changé : un autre coup a été joué.'), {
          status: 409,
        });
      }
      if (end) service.finish(game.code, end);
    });
    // Récit 7 : l'adversaire et les spectateurs reçoivent le coup sans recharger.
    notify(game.code);
    res.json(service.view(game.code, req.player.id));
  });

  // Récit 5 : j'abandonne. La partie est perdue pour moi, gagnée pour l'adversaire.
  app.post('/api/games/:code/resign', requireAuth, (req, res) => {
    const game = loadGameFor(req, res);
    if (!game) return;
    if (!requireActive(game, res)) return;
    const winner = opponentOf(colorOf(game, req.player.id));
    repo.transaction(() => service.finish(game.code, { result: winner, reason: 'resignation' }));
    notify(game.code);
    res.json(service.view(game.code, req.player.id));
  });

  // ------------------------------------------------------------ Gestion d'erreurs

  app.use('/api', (req, res) => res.status(404).json({ error: 'Route inconnue.' }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    // Le middleware final convertit les exceptions en réponse JSON homogène.
    console.error(err);
    const status = err.status ?? err.statusCode ?? 500;
    res.status(status).json({ error: status === 500 ? 'Erreur interne du serveur.' : err.message });
  });

  // ------------------------------------------------------------ Fonctions utiles

  /**
   * Pour les routes qui ÉCRIVENT (coup, abandon) : charge la partie et vérifie que
   * le joueur connecté y participe. Un spectateur connecté reçoit 403.
   */
  function loadGameFor(req, res) {
    // Le code d'URL est normalisé avant la recherche en base.
    const game = repo.games.find(normalizeCode(req.params.code));
    if (!game) {
      res.status(404).json({ error: 'Partie introuvable.' });
      return null;
    }
    // Les deux joueurs, plus le créateur d'une partie en attente : requireActive lui
    // répondra ensuite « pas encore commencée » (409) plutôt que 403.
    const isCreator = game.creator_id === req.player.id;
    if (!isCreator && !colorOf(game, req.player.id)) {
      res.status(403).json({ error: 'Vous ne participez pas à cette partie.' });
      return null;
    }
    return game;
  }

  function requireActive(game, res) {
    // Les deux états non actifs ont des erreurs différentes pour aider l'interface.
    if (game.status === 'waiting') {
      res.status(409).json({ error: "La partie n'a pas encore commencé." });
      return false;
    }
    if (game.status === 'finished') {
      res.status(409).json({ error: 'La partie est terminée.' });
      return false;
    }
    return true;
  }

  return app;
}

/** Une ligne d'historique, du point de vue du joueur. */
function historyEntry(game, playerId) {
  // L'historique est calculé du point de vue du joueur qui le consulte.
  const color = colorOf(game, playerId);
  const opponent = opponentOf(color);
  return {
    code: game.code,
    finishedAt: game.finished_at,
    color,
    opponent: game[`${opponent}_name`],
    outcome: game.result === 'draw' ? 'draw' : game.result === color ? 'win' : 'loss',
    reason: game.end_reason,
    eloBefore: game[`${color}_elo_before`],
    eloAfter: game[`${color}_elo_after`],
  };
}

function isSquare(value) {
  // Une case valide est une lettre de a à h suivie d'un chiffre de 1 à 8.
  return typeof value === 'string' && /^[a-h][1-8]$/.test(value);
}
