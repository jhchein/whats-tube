# whats-tube

A small, local-first film and series recommender for solo or shared movie nights.
Zero npm dependencies, no build step, SQLite storage, and ready to run with Docker Compose.

![whats-tube Evening Pot (Abend-Topf) showing a shared movie pick for two profiles with streaming availability and live tuning](docs/screenshot.png)

> **Language note:** The web UI, age ratings (FSK), and streaming provider catalog are currently in German (`de-DE` / Germany). The HTML document declares `lang="de"` so browser translation works out of the box; native English UI support is planned as a follow-up.

## What it does

- **Tonight (*Heute Abend*):** Up to three recommendations for any combination of local profiles, tailored to mood, runtime, release year, streaming subscriptions (JustWatch DE via TMDB), occasion presets, and hard filters (must/avoid genres, minimum rating, original language, FSK age rating, content keywords, ended series, rewatch seen movies).
- **Evening Pot (*Abend-Topf*) & Leftovers (*Restetopf*):** Toss a shortlist of candidate films and series into a shared pot (with fast autocomplete and one-tap drawers), set mood, time limit, no-gos, and personal boost stamps, pick a winner with live client-side tuning and series evening portions, and keep runners-up in the leftover pot without marking them as dislikes.
- **Separate taste, progress, and reactions:** Ratings (`1.0`–`10.0` in `0.1` steps plus optional notes), voluntary series progress (including one-click "caught up to latest aired episode"), shared series reservations (*Gemeinsam reservieren*), a shared watchlist (*Merkliste*) with one reserved slot, three-level declines (*not tonight*, fading *rather not* over 8 weeks, reversible *veto*), and occasional rediscovery every 5th round.
- **Offline first, live when configured:** Works immediately with 14 editorial starter titles and manually added titles. Add TMDB, OMDb, and/or Microsoft Decision (Azure AI Foundry) whenever you want live metadata, streaming availability, external ratings, and AI-assisted ranking.

For definitions of the German domain terms used in the UI, see [CONTEXT.md](CONTEXT.md).

## Quick start (Docker Compose)

Prerequisites: Docker with Compose v2.24 or newer (`docker compose version`).

```bash
git clone https://github.com/jhchein/whats-tube.git
cd whats-tube
docker compose up -d
```

Open <http://127.0.0.1:4317>. By default, `docker compose up -d` pulls the prebuilt multi-arch `runtime` image from `ghcr.io/jhchein/whats-tube:latest` and works offline right away (no keys required). To update to the latest patched image later, run `docker compose pull && docker compose up -d`. If you edit code locally or build the optional `azure-cli` stage, pass `--build` (`docker compose up -d --build`).

1. Open **Einstellungen** to rename the two starter profiles or add more people.
2. Open **Unsere Historie** to rate a few favorites and misses per person.
3. Open **Heute Abend** or **Abend-Topf** to get suggestions.

Your SQLite database lives in `./data/whats-tube.sqlite` on the host, so `docker compose down -v` **never** deletes your data. Daily SQLite backups are written to `./backups` (14 kept).

> **Linux permissions note:** The container runs as UID/GID `1000` (`node`). Because `./data` and `./backups` exist after cloning, standard single-user Linux/WSL/macOS/Windows setups work out of the box. If your host user has a different UID, run `chown -R 1000:1000 data backups` or set `user:` in `compose.override.yaml`.

### Run locally without Docker

Requires Node.js 24 or newer (uses built-in `node:sqlite`, zero npm dependencies).

```bash
npm start
```

Open <http://127.0.0.1:4317>.

## Configuration & secrets

All external integrations are optional. Configuration is read from environment variables and can be supplied in any of four ways (first non-empty value wins):

1. **Plain values in `compose.override.yaml` (git-ignored):** Easiest for local or home-server setups. Copy [compose.override.example.yaml](compose.override.example.yaml) to `compose.override.yaml` and fill in what you need.
2. **Host environment variables / password-manager CLIs:** Export variables in your shell or launch via tools such as `op run`, `bw`, or `direnv`. Host variables override `.env`.
3. **Local `.env` file (git-ignored):** Copy [.env.example](.env.example) to `.env` and edit it. Both `docker compose` and `npm start` load `.env` automatically.
4. **File-based Docker secrets (`*_FILE`):** Set `TMDB_READ_TOKEN_FILE`, `OMDB_API_KEY_FILE`, or `DECISION_API_KEY_FILE` to a file path (for example `/run/secrets/...` via Docker Compose `secrets:`; see [compose.override.example.yaml](compose.override.example.yaml)).

After changing environment variables in Docker, recreate the container so the new values take effect:

```bash
docker compose up -d --force-recreate whats-tube
```

| Variable | Purpose |
| --- | --- |
| `TMDB_READ_TOKEN` (or `_FILE`) | TMDB v4 API Read Access Token (not the v3 API key) for search, metadata, trailers, and German JustWatch flatrate availability. |
| `OMDB_API_KEY` (or `_FILE`) | Optional IMDb and Rotten Tomatoes ratings via OMDb (matched by TMDB's IMDb ID). If rejected or rate-limited, suggestions continue without OMDb ratings and pause retries for 15 minutes. |
| `DECISION_ENDPOINT` | Optional full HTTPS URL of an existing Microsoft Foundry Decision deployment, ending in `/providers/microsoft/v1/systemone`. |
| `DECISION_DEPLOYMENT` | Deployment name of the Microsoft Decision model. |
| `DECISION_AUTH` | `api-key` (default) or `azure-cli` (Entra token via local Azure CLI session). No automatic fallback between modes. |
| `DECISION_API_KEY` (or `_FILE`) | Required when `DECISION_AUTH=api-key`. Ignored for `azure-cli`. |
| `DECISION_AZURE_TENANT` | Optional tenant UUID guard for `DECISION_AUTH=azure-cli`. Fails closed if `az` is signed in to another tenant. |
| `DECISION_AZURE_SUBSCRIPTION` | Optional subscription UUID guard for `DECISION_AUTH=azure-cli`. Fails closed if `az` points to another subscription. |
| `PORT` | Server port (default `4317`). In Docker Compose, also controls the published host port. |
| `HOST` | Bind address (default `127.0.0.1` locally, `0.0.0.0` inside Docker). |
| `BIND_ADDRESS` | Host interface Docker binds the published port to (default `127.0.0.1`). |
| `ALLOWED_HOSTS` | Comma-separated extra allowed `host` or `host:port` entries for LAN/reverse-proxy access (`127.0.0.1:<PORT>` and `localhost:<PORT>` are always allowed). All other `Host` / `Origin` headers receive HTTP 403. |
| `DATA_FILE` | Path to the SQLite database file (default `./data/whats-tube.sqlite`, `/data/whats-tube.sqlite` in Docker). |
| `BACKUP_DIR` | Local (`npm start`) directory for daily consistent SQLite backups (14 kept). In Docker, the container always writes to `/backups`; use `BACKUP_HOST_DIR` to choose the host folder. |
| `WHATS_TUBE_IMAGE` | Docker image name/tag (default `ghcr.io/jhchein/whats-tube:latest`). Set to a local name such as `whats-tube:azure-cli` when building the optional `azure-cli` target. |
| `WHATS_TUBE_TARGET` | Docker build target: `runtime` (default, ~350 MB Node image) or `azure-cli` (~1.3 GB, adds `az` CLI). |

### Microsoft Decision (Azure AI Foundry)

whats-tube never creates or modifies cloud resources. You can connect an existing Microsoft Decision deployment in two ways:

- **API key (`DECISION_AUTH=api-key`, default):** Works locally and in the lean default Docker image. Set `DECISION_ENDPOINT`, `DECISION_DEPLOYMENT`, and `DECISION_API_KEY` (or `DECISION_API_KEY_FILE`).
- **Entra / Azure CLI (`DECISION_AUTH=azure-cli`):** Useful when local API-key authentication is disabled by policy. Endpoints must point to an Azure AI host (`*.services.ai.azure.com`, `*.cognitiveservices.azure.com`, or `*.openai.azure.com`).
  - **Locally (`npm start`):** Uses your existing `az login` session directly. Tokens are kept in memory only, validated for tenant/audience/expiry, and refreshed 2 minutes before expiry. The app never runs `az login` or switches profiles.
  - **In Docker:** Enable Option C in `compose.override.yaml` (see [compose.override.example.yaml](compose.override.example.yaml)), which sets `target: azure-cli`, `image: whats-tube:azure-cli`, and `pull_policy: build` (~1.3 GB local image, so `docker compose pull` never overwrites it with the remote `runtime` image). Build once with `docker compose build`, then mount a writable Azure CLI config folder into `/home/node/.azure`: on Linux hosts you can mount `~/.azure`; on Windows and macOS hosts, mount `./azure-config:/home/node/.azure` (git-ignored) and sign in once with `docker compose run --rm whats-tube az login --use-device-code`, because Windows DPAPI / macOS Keychain token caches are not readable inside Linux containers. The default `runtime` build skips this stage so the standard image stays small.
  - Set `DECISION_AZURE_TENANT` and/or `DECISION_AZURE_SUBSCRIPTION` if you want the app to refuse model calls whenever your active `az` context points elsewhere.

**Privacy & outbound data:**
- **TMDB** receives search queries, title lookups, selected streaming provider IDs, and favorite title IDs (rated `>= 7.5`) for recommendations. Ratings and notes are not sent to TMDB.
- **OMDb** receives IMDb IDs.
- **Microsoft Decision** (when enabled under *Heute Abend* or in *Abend-Topf*) receives ratings, notes, series progress, interests, fading "rather not" titles, candidate descriptions, and the optional pot wish text. Local profile names are never sent. Do not put sensitive information into notes.

## Security & network access

**Do not expose whats-tube directly to the public internet.**

- There is **no user authentication** and no multi-tenant isolation. Anyone who can reach the app can read and edit all profiles, ratings, notes, and settings.
- By default, both `npm start` and `compose.yaml` bind to `127.0.0.1:4317` only.
- If you want to use it across devices in your household, put it behind a private network (such as Tailscale Serve or a LAN-only reverse proxy with an IP allowlist) and list those hostnames in `ALLOWED_HOSTS`. See Option D in [compose.override.example.yaml](compose.override.example.yaml) for a Traefik example.
- Keep `compose.override.yaml`, `.env`, and `secrets/` out of version control (all are in `.gitignore`).

## Backups, export & restore

In Docker, the server writes at most one consistent SQLite snapshot every 23 hours (`whats-tube-YYYYMMDD-HHMMSS.sqlite`, UTC) to `./backups` (configurable via `BACKUP_HOST_DIR`) and keeps the latest 14. Backups on the same host disk do not replace offsite disaster recovery.

To export a consistent snapshot while the app is running, or compare two database files without printing personal data:

```bash
# Locally
node scripts/data.mjs export data/whats-tube.sqlite /tmp/backup.sqlite
node scripts/data.mjs digest data/whats-tube.sqlite

# Inside Docker
docker compose exec whats-tube node scripts/data.mjs digest /data/whats-tube.sqlite
```

To restore a backup in Docker:

```bash
docker compose down
rm -f data/whats-tube.sqlite-wal data/whats-tube.sqlite-shm
cp backups/whats-tube-<timestamp>.sqlite data/whats-tube.sqlite
docker compose up -d
```

## Development & tests

```bash
npm run check
npm test
```

Tests run against temporary or in-memory SQLite databases and mocked HTTP/Azure CLI responses. No external keys or network access are required.

## Data sources & attribution

- [TMDB API](https://developer.themoviedb.org/docs/getting-started)
- [JustWatch availability via TMDB](https://developer.themoviedb.org/reference/movie-watch-providers)
- [OMDb API](https://www.omdbapi.com/)
- [Microsoft Decision API](https://learn.microsoft.com/en-us/azure/foundry/foundry-models/how-to/use-foundry-models-microsoft-decision)

This product uses the TMDB API but is not endorsed or certified by TMDB.
Streaming availability data is provided by JustWatch. Provider terms and attribution rules apply.

## License

[MIT](LICENSE)
