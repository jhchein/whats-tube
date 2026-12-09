# Configuration, security, and operations

This guide covers all configuration options, external service authentication, network hardening, Linux permissions, backups, and local development for whats-tube. For the quick start and feature overview, see [README.md](../README.md).

## Supplying configuration and secrets

All external integrations are optional. The server reads configuration from environment variables and accepts four input methods, where the first non-empty value wins.

1. **Plain values in `compose.override.yaml` (git-ignored).** Copy [compose.override.example.yaml](../compose.override.example.yaml) to `compose.override.yaml` and fill in the values you need. This is the simplest option for local or home-server Docker setups.
2. **Host environment variables or password-manager CLIs.** Export variables in your shell or launch the app through tools such as `op run`, `bw`, or `direnv`. Host variables override `.env`.
3. **Local `.env` file (git-ignored).** Copy [.env.example](../.env.example) to `.env` and edit it. Both `docker compose` and `npm start` load `.env` automatically.
4. **File-based Docker secrets (`*_FILE`).** Set `TMDB_READ_TOKEN_FILE`, `OMDB_API_KEY_FILE`, or `DECISION_API_KEY_FILE` to a file path, such as `/run/secrets/...` via Docker Compose `secrets:`. See [compose.override.example.yaml](../compose.override.example.yaml) for an example.

After changing environment variables in Docker, recreate the container so the new values take effect:

```bash
docker compose up -d --force-recreate whats-tube
```

## Environment variables

Every variable below has a safe local default or is optional. Keep API keys and tokens in git-ignored files or Docker secrets.

| Variable | Purpose |
| --- | --- |
| `TMDB_READ_TOKEN` (or `_FILE`) | TMDB v4 API Read Access Token (not the v3 API key) for search, metadata, trailers, and German JustWatch flatrate availability. |
| `OMDB_API_KEY` (or `_FILE`) | Optional IMDb and Rotten Tomatoes ratings via OMDb, matched by TMDB's IMDb ID. If rejected or rate-limited, suggestions continue without OMDb ratings and pause retries for 15 minutes. |
| `DECISION_ENDPOINT` | Optional full HTTPS URL of an existing Microsoft Foundry Decision deployment, ending in `/providers/microsoft/v1/systemone`. |
| `DECISION_DEPLOYMENT` | Deployment name of the Microsoft Decision model. |
| `DECISION_AUTH` | `api-key` (default) or `azure-cli` (Entra token via local Azure CLI session). There is no automatic fallback between modes. |
| `DECISION_API_KEY` (or `_FILE`) | Required when `DECISION_AUTH=api-key`. Ignored for `azure-cli`. |
| `DECISION_AZURE_TENANT` | Optional tenant UUID guard for `DECISION_AUTH=azure-cli`. Fails closed if `az` is signed in to another tenant. |
| `DECISION_AZURE_SUBSCRIPTION` | Optional subscription UUID guard for `DECISION_AUTH=azure-cli`. Fails closed if `az` points to another subscription. |
| `PORT` | Server port (default `4317`). In Docker Compose, this also controls the published host port. |
| `HOST` | Bind address (default `127.0.0.1` locally, `0.0.0.0` inside Docker). |
| `BIND_ADDRESS` | Host interface that Docker binds the published port to (default `127.0.0.1`). |
| `ALLOWED_HOSTS` | Comma-separated extra allowed `host` or `host:port` entries for LAN or reverse-proxy access (`127.0.0.1:<PORT>` and `localhost:<PORT>` are always allowed). All other `Host` and `Origin` headers receive HTTP 403. |
| `DATA_FILE` | Path to the SQLite database file (default `./data/whats-tube.sqlite`, `/data/whats-tube.sqlite` in Docker). |
| `BACKUP_DIR` | Local (`npm start`) directory for daily consistent SQLite backups (14 kept). In Docker, the container always writes to `/backups`; use `BACKUP_HOST_DIR` to choose the host folder. |
| `WHATS_TUBE_IMAGE` | Docker image name and tag (default `ghcr.io/jhchein/whats-tube:latest`). Set to a local name such as `whats-tube:azure-cli` when building the optional `azure-cli` target. |
| `WHATS_TUBE_TARGET` | Docker build target: `runtime` (default, ~350 MB Node image) or `azure-cli` (~1.3 GB, adds `az` CLI). |

## TMDB and OMDb setup

Without external keys, whats-tube runs offline with 14 starter titles and manually added entries. Connect TMDB first for full catalog search, posters, and German streaming availability, then add OMDb if you want IMDb and Rotten Tomatoes scores alongside TMDB ratings.

- **TMDB (`TMDB_READ_TOKEN`).** Create a free account, request API access under [TMDB API settings](https://www.themoviedb.org/settings/api) (see the [TMDB getting started guide](https://developer.themoviedb.org/docs/getting-started)), and copy the long **API Read Access Token (v4 auth)** rather than the shorter v3 API key.
- **OMDb (`OMDB_API_KEY`).** Request a free or paid key on the [OMDb API key page](https://www.omdbapi.com/apikey.aspx) and click the activation link in the confirmation email. OMDb lookups use the IMDb IDs provided by TMDB, so configure `TMDB_READ_TOKEN` alongside `OMDB_API_KEY`.

## Microsoft-Decision-1.1 (Azure AI Foundry)

Optional AI-assisted ranking in *Heute Abend* and *Abend-Topf* uses an existing `Microsoft-Decision-1.1` deployment in Microsoft Foundry. For step-by-step portal and CLI deployment instructions, API-key vs. Entra (`azure-cli`) authentication, Docker `azure-cli` builds, and tenant/subscription guards, see [docs/decision-setup.md](decision-setup.md).

## Privacy and outbound data

Each external integration receives only the fields required for its task. Local profile names are never sent to any external service.

- **TMDB** receives search queries, title lookups, selected streaming provider IDs, and favorite title IDs (rated `7.5` or higher) for recommendations. Ratings and personal notes are not sent to TMDB.
- **OMDb** receives IMDb IDs only.
- **Microsoft Decision** (when enabled under *Heute Abend* or in *Abend-Topf*) receives ratings, notes, series progress, interests, fading "rather not" titles, candidate descriptions, and the optional pot wish text. Do not put sensitive information into notes.

## Security and network access

Do not expose whats-tube directly to the public internet. The app has no user authentication and no multi-tenant isolation, so anyone who can reach the server can read and edit all profiles, ratings, notes, and settings.

- Both `npm start` and `compose.yaml` bind to `127.0.0.1:4317` by default.
- To share the app across devices in your household, place it behind a private network such as Tailscale Serve or a LAN-only reverse proxy with an IP allowlist, and list those hostnames in `ALLOWED_HOSTS`. See Option D in [compose.override.example.yaml](../compose.override.example.yaml) for a Traefik example.
- Keep `compose.override.yaml`, `.env`, and `secrets/` out of version control. All three are listed in `.gitignore`.

## Docker updates and Linux permissions

By default, `docker compose up -d` pulls the prebuilt multi-arch `runtime` image from `ghcr.io/jhchein/whats-tube:latest`. Run `docker compose pull && docker compose up -d` to update to the latest patched image. Pass `--build` (`docker compose up -d --build`) when you edit code locally or build the optional `azure-cli` stage.

The container runs as UID/GID `1000` (`node`). Because `./data` and `./backups` exist after cloning, standard single-user Linux, WSL, macOS, and Windows setups work without extra steps. If your host user has a different UID, run `chown -R 1000:1000 data backups` or set `user:` in `compose.override.yaml`.

## Backups, export, and restore

Your SQLite database lives in `./data/whats-tube.sqlite` on the host, so `docker compose down -v` never deletes your data. In Docker, the server writes at most one consistent SQLite snapshot every 23 hours (`whats-tube-YYYYMMDD-HHMMSS.sqlite`, UTC) to `./backups` (configurable via `BACKUP_HOST_DIR`) and keeps the latest 14. Backups on the same host disk do not replace offsite disaster recovery.

Export a consistent snapshot while the app is running, or compare two database files without printing personal data:

```bash
# Locally
node scripts/data.mjs export data/whats-tube.sqlite /tmp/backup.sqlite
node scripts/data.mjs digest data/whats-tube.sqlite

# Inside Docker
docker compose exec whats-tube node scripts/data.mjs digest /data/whats-tube.sqlite
```

Restore a backup in Docker:

```bash
docker compose down
rm -f data/whats-tube.sqlite-wal data/whats-tube.sqlite-shm
cp backups/whats-tube-<timestamp>.sqlite data/whats-tube.sqlite
docker compose up -d
```

## Development and tests

Run syntax checks and the test suite locally with Node.js 24 or newer:

```bash
npm run check
npm test
```

Tests run against temporary or in-memory SQLite databases and mocked HTTP and Azure CLI responses. No external keys or network access are required.
