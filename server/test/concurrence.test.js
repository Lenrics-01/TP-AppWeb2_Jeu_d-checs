// Tests de la concurrence (ajout avancé du projet 2) :
//   - deux requêtes simultanées ne cassent pas la partie ;
//   - un coup joué sur une position périmée est refusé ;
//   - un abandon et un mat simultanés donnent un seul résultat.
//
// Comme le recommandent les notes de cours (« Lire, vérifier, écrire »), la plupart
// de ces tests sont « au ralenti » : on lit deux fois, puis on écrit deux fois, dans
// un ordre choisi. Ils échouent à coup sûr sans la protection, et passent à coup sûr
// avec elle (un Promise.all peut passer par chance).
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer } from './helpers.js';
import { createGameService } from '../src/gameService.js';

let api;
beforeEach(async () => {
  api = await startTestServer();
});
afterEach(async () => {
  await api.close();
});

// Joue un coup par HTTP, avec le ply (nombre de coups) que le joueur voyait.
function move(game, player, from, to, ply) {
  return api.request('POST', `/api/games/${game.code}/moves`, {
    token: player.token,
    body: { from, to, ply },
  });
}

describe('Un coup joué sur une position périmée est refusé', () => {
  it('refuse (409) un coup choisi avant le dernier coup de la partie', async () => {
    const game = await api.startGame();
    await api.playSan(game, ['e4', 'e5']); // la partie est rendue à 2 coups

    // Un deuxième onglet de blanc, resté sur la position de départ (0 coup), joue d4.
    // d4 serait légal sur la position actuelle : seul ply révèle que le joueur ne l'a pas vue.
    const res = await move(game, game.white, 'd2', 'd4', 0);
    assert.equal(res.status, 409);
    assert.match(res.body.error, /position a changé/);

    const seen = await api.request('GET', `/api/games/${game.code}`);
    assert.deepEqual(seen.body.moves, ['e4', 'e5']);
  });

  it('accepte un coup qui annonce la bonne position', async () => {
    const game = await api.startGame();
    await api.playSan(game, ['e4', 'e5']);
    const res = await move(game, game.white, 'd2', 'd4', 2);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.moves, ['e4', 'e5', 'd4']);
  });

  it('refuse (400) un ply qui n’est pas un entier', async () => {
    const game = await api.startGame();
    const res = await move(game, game.white, 'e2', 'e4', 'zéro');
    assert.equal(res.status, 400);
  });
});

describe('Deux écritures simultanées du même coup : une seule passe', () => {
  it('au ralenti : le deuxième coup au même rang n’est pas écrit', async () => {
    const game = await api.startGame();
    const fen = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
    // Deux requêtes ont lu la même partie (0 coup) et écrivent toutes les deux le coup 1.
    const first = api.repo.games.addMove({ code: game.code, ply: 1, san: 'e4', from: 'e2', to: 'e4', fen });
    const second = api.repo.games.addMove({ code: game.code, ply: 1, san: 'd4', from: 'd2', to: 'd4', fen });

    assert.equal(first, true);
    assert.equal(second, false);
    assert.deepEqual(api.repo.games.listMoves(game.code).map((m) => m.san), ['e4']);
  });

  it('au ralenti : un coup écrit après la fin de la partie est annulé en entier', async () => {
    const game = await api.startGame();
    // La requête du coup a lu une partie active... puis l'adversaire abandonne.
    await api.request('POST', `/api/games/${game.code}/resign`, { token: game.black.token });

    // L'écriture conditionnelle refuse, et la transaction retire le coup inséré.
    assert.throws(() =>
      api.repo.transaction(() => {
        const written = api.repo.games.addMove({
          code: game.code, ply: 1, san: 'e4', from: 'e2', to: 'e4', fen: 'peu importe',
        });
        if (!written) throw new Error('refusé');
      }),
    );
    assert.equal(api.repo.games.listMoves(game.code).length, 0);
  });

  it('deux coups envoyés en même temps : un 200 et un 409, la partie reste correcte', async () => {
    const game = await api.startGame();
    const [a, b] = await Promise.all([
      move(game, game.white, 'e2', 'e4', 0),
      move(game, game.white, 'd2', 'd4', 0),
    ]);
    assert.deepEqual([a.status, b.status].sort(), [200, 409]);
    const seen = await api.request('GET', `/api/games/${game.code}`);
    assert.equal(seen.body.moves.length, 1);
  });
});

describe('Un abandon et un mat simultanés donnent un seul résultat', () => {
  it('au ralenti : la deuxième fin de partie est refusée et les Elo ne changent qu’une fois', async () => {
    const game = await api.startGame();
    const service = createGameService(api.repo);
    // Deux requêtes ont lu une partie active : l'une termine par abandon, l'autre par mat.
    api.repo.transaction(() => service.finish(game.code, { result: 'white', reason: 'resignation' }));
    assert.throws(
      () => api.repo.transaction(() => service.finish(game.code, { result: 'black', reason: 'checkmate' })),
      (error) => error.status === 409,
    );

    const seen = await api.request('GET', `/api/games/${game.code}`);
    assert.equal(seen.body.result, 'white');
    assert.equal(seen.body.reason, 'resignation');
    assert.equal(seen.body.white.eloAfter, 1010);
    assert.equal(seen.body.black.eloAfter, 990);
    const white = await api.request('GET', '/api/me', { token: game.white.token });
    assert.equal(white.body.elo, 1010); // pas 1020 : un seul calcul
  });

  it('par HTTP : noir abandonne et donne mat en même temps, une seule des deux requêtes gagne', async () => {
    const game = await api.startGame();
    await api.playSan(game, ['f3', 'e5', 'g4']); // noir peut jouer Qh4#

    const [resign, mate] = await Promise.all([
      api.request('POST', `/api/games/${game.code}/resign`, { token: game.black.token }),
      move(game, game.black, 'd8', 'h4', 3),
    ]);
    assert.deepEqual([resign.status, mate.status].sort(), [200, 409]);

    const seen = await api.request('GET', `/api/games/${game.code}`);
    assert.equal(seen.body.status, 'finished');
    // Les Elo ont été mis à jour une seule fois : le total reste 2000.
    assert.equal(seen.body.white.eloAfter + seen.body.black.eloAfter, 2000);
    assert.equal(Math.abs(seen.body.white.eloAfter - 1000), 10);
  });
});
