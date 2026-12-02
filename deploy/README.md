# Déploiement

La machine de déploiement n'a besoin que de **Docker** (avec `docker compose`). Le code source n'y est pas : les images du client et du serveur sont téléchargées depuis GHCR.

## Déployer sur Azure avec HTTPS

Le client est le seul service accessible depuis Internet. Caddy termine HTTPS puis relaie les requêtes vers le client; celui-ci appelle l'API sur le réseau privé Docker et relaie aussi Socket.IO. L'API ne publie aucun port.

### 1. Publier une image qui reconnaît le proxy HTTPS

Le client doit faire confiance à un seul proxy pour que React Router voie le protocole `https` et génère le bon callback OAuth. `client/server.js` active cette confiance seulement lorsque `TRUST_PROXY=true`.

Le workflow CI publie les images GHCR uniquement après un push sur `main`. Après avoir intégré cette branche à `main`, attendez que CI réussisse, puis notez le tag `sha-xxxxxxx` de ce commit. Vous le mettrez dans `.env` à l'étape 4.

### 2. Créer la VM Azure

Azure for Students limite parfois les régions disponibles. Dans le portail Azure, recherchez **Policy** → **Authoring** → **Assignments** → **Allowed resource deployment regions** → **Parameters**; choisissez une région de `allowedLocations`. Si aucune taille B convenable n'est offerte, essayez une autre région permise.

Créez un groupe de ressources, puis une machine virtuelle avec ces paramètres :

| Champ                      | Valeur                                                         |
| -------------------------- | -------------------------------------------------------------- |
| Groupe de ressources       | Créez-en un, par exemple `echecs`                           |
| Nom de la VM               | `echecs`                                                     |
| Image                      | Ubuntu Server 24.04 LTS, x64                                   |
| Taille                     | Une taille B avec au moins 2 Go de mémoire                    |
| Options de disponibilité  | Aucune redondance d'infrastructure requise                     |
| Authentification           | Clé SSH publique                                              |
| Utilisateur administrateur | `azureuser` (ou le nom choisi dans les commandes ci-dessous) |
| Ports entrants             | SSH (22), HTTP (80), HTTPS (443)                               |

Téléchargez la clé privée et gardez-la dans votre dossier `.ssh` (Windows : `C:\Users\<VOUS>\.ssh\echecs_key.pem`; macOS/Linux : `~/.ssh/echecs_key.pem`). Sur macOS/Linux, protégez-la avec `chmod 600 ~/.ssh/echecs_key.pem`.

### 3. Attribuer un nom DNS et configurer GitHub OAuth

Dans la ressource **Public IP address** de la VM, choisissez **Configuration** et attribuez un **DNS name label**. Le nom complet ressemble à `echecs-alice.canadacentral.cloudapp.azure.com`; utilisez ce nom comme `DOMAIN` ci-dessous.

Dans GitHub → **Settings** → **Developer settings** → **OAuth Apps**, créez une application OAuth (ou modifiez-en une) :

- Homepage URL : `https://DOMAIN`
- Authorization callback URL : `https://DOMAIN/login`

Remplacez `DOMAIN` par le nom DNS complet, sans `https://` ni barre oblique finale.

### 4. Préparer les fichiers de déploiement

Sur votre poste, dans `deploy/`, copiez `.env.example` en `.env` :

```powershell
Copy-Item .env.example .env
```

Dans `.env`, configurez :

- `TAG` : le tag `sha-xxxxxxx` publié pour le commit intégré à `main`.
- `DOMAIN` : le nom DNS complet créé à l'étape 3 (remplacez la valeur d'exemple).
- `GITHUB_CLIENT_ID` et `GITHUB_CLIENT_SECRET` : les identifiants de l'application OAuth.
- `SESSION_SECRET` : une valeur aléatoire, par exemple la sortie de `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.
- `COOKIE_SECURE=true`.

Ne publiez jamais le fichier `.env` : il contient des secrets.

Le fichier `Caddyfile` déjà présent dans `deploy/` doit contenir :

```caddyfile
{$DOMAIN} {
    reverse_proxy client:3000
}
```

Caddy demande et renouvelle automatiquement le certificat Let's Encrypt pour ce nom. Il faut que le nom DNS pointe vers l'adresse publique de la VM et que les ports 80 et 443 soient autorisés dans le réseau Azure.

Le fichier `deploy/compose.yml` est déjà configuré pour cette architecture : `caddy` publie les ports 80 et 443, tandis que `client` et `server` restent privés. `TRUST_PROXY` est activé pour le client derrière Caddy. Ne publiez pas de ports pour `server` : Caddy relaie les requêtes au client, qui transmet Socket.IO à l'API.

### 5. Installer Docker sur la VM

Connectez-vous depuis votre poste (PowerShell sous Windows) :

```powershell
ssh -i "$HOME\.ssh\echecs_key.pem" azureuser@DOMAIN
```

Sur la VM Ubuntu, installez Docker et autorisez votre utilisateur à l'utiliser :

```sh
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker "$USER"
exit
```

Reconnectez-vous pour charger le nouveau groupe, puis vérifiez l'installation (PowerShell) :

```powershell
ssh -i "$HOME\.ssh\echecs_key.pem" azureuser@DOMAIN
```

Sur la VM :

```sh
docker run --rm hello-world
```

Un membre du groupe `docker` peut obtenir des privilèges équivalents à root; n'ajoutez que des comptes de confiance.

### 6. Copier les fichiers et démarrer

Depuis votre poste, toujours dans `deploy/` :

```powershell
scp -i "$HOME\.ssh\echecs_key.pem" compose.yml Caddyfile .env azureuser@DOMAIN:~
```

Sur la VM :

```sh
docker compose pull
docker compose up -d
docker compose ps
docker compose logs -f caddy
```

Attendez dans les journaux Caddy le message indiquant que le certificat a été obtenu, puis quittez les journaux avec `Ctrl+C`. `docker compose ps` doit montrer que seul `caddy` publie les ports 80 et 443.

Ouvrez `https://DOMAIN` dans un navigateur. Le cadenas doit être valide sans importer de certificat. Testez la connexion GitHub et une partie à deux joueurs; dans les outils de développement, onglet **Réseau** → **WS**, vérifiez que `/socket.io` se connecte.

### Dépannage Azure

- **Caddy n'obtient pas de certificat** (`challenge failed`, `timeout`) : vérifiez que le DNS Azure pointe vers la VM et que les ports 80/443 sont autorisés dans le groupe de sécurité réseau Azure.
- **502 Bad Gateway** juste après le démarrage : attendez quelques secondes que le client et le serveur démarrent.
- **GitHub refuse le callback** : l'URL de rappel doit être exactement `https://DOMAIN/login`; vérifiez aussi que l'image déployée contient le changement `TRUST_PROXY` et que `TRUST_PROXY: "true"` est dans l'environnement du client.
- **Images non trouvées** : vérifiez `GHCR_OWNER`, `IMAGE_NAME` et `TAG` dans `.env`; le tag doit correspondre à une image publiée.
- **Port déjà utilisé** : vérifiez qu'aucun autre service n'utilise 80 ou 443 sur la VM.

## Développement local

Le dossier `deploy/` est prévu pour Caddy et HTTPS sur une VM. Pour lancer l'application en HTTP depuis le code source sur votre poste, utilisez le `compose.yml` à la racine du dépôt ou suivez les instructions du [README du projet](../README.md).

## Sessions et temps réel

`SESSION_SECRET` est transmis au client et à l'API. Le client s'en sert pour signer le cookie `echecs_session`; l'API relit ce cookie à l'ouverture d'une connexion Socket.IO. Les deux services doivent donc avoir le même secret.

Pour vérifier le temps réel, ouvrez le site dans une fenêtre normale et une fenêtre privée, connectez deux comptes, créez puis rejoignez une partie et jouez un coup. Il doit apparaître chez l'autre joueur sans recharger. La connexion `/socket.io` passe par le client, qui la relaie à l'API.

## Arrêter, mettre à jour

```sh
docker compose down         # arrête et supprime les conteneurs; les volumes restent
docker compose down -v      # supprime aussi les volumes : les parties et le certificat sont perdus
```

Pour une nouvelle version, modifiez `TAG` dans `.env`, puis exécutez `docker compose pull` et `docker compose up -d`.

## Où vivent les données

La base SQLite est le fichier `/data/echecs.sqlite` du conteneur `server`, dans le volume nommé `echecs-data`. Un redémarrage, `docker compose down` ou une mise à jour de l'image ne l'efface pas. Seul `docker compose down -v` (ou `docker volume rm`) la supprime.

Caddy conserve les données de certificats dans `caddy-data`; gardez ce volume lors d'un redémarrage ou d'une mise à jour. Les connexions Socket.IO vivent en mémoire : après un redémarrage du serveur, les navigateurs se reconnectent seuls et la partie continue.

## Nettoyer Azure

Quand la VM n'est plus utilisée, supprimez le groupe de ressources Azure pour effacer la VM, son disque et son adresse IP. Si le groupe sert à d'autres ressources, supprimez uniquement celles qui ne sont plus nécessaires.
