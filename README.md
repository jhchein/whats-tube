![whats-tube: Two tastes. One movie night.](docs/social-preview.png)

# whats-tube

A local-first film and series recommender for solo or shared movie nights. Built so two or more people can pick something together without averaging away either person's taste.

`0 npm dependencies` · `No build step` · `Node 24+ built-in SQLite` · `Docker Compose ready`

## Quick start

Prerequisites: Docker with Compose v2.24 or newer (`docker compose version`), or Node.js 24 or newer for local runs.

```bash
git clone https://github.com/jhchein/whats-tube.git
cd whats-tube
docker compose up -d
```

Open <http://127.0.0.1:4317>. Without Docker, run `npm start` (no `npm install` needed).

1. Open **Einstellungen** to rename the two starter profiles or add more people.
2. Open **Unsere Historie** to rate a few favorites and misses per person.
3. Open **Heute Abend** or **Abend-Topf** to get suggestions.

![whats-tube Evening Pot (Abend-Topf) showing a shared movie pick for two profiles with streaming availability and live tuning](docs/screenshot.png)

> **Language note:** The web UI, age ratings (FSK), and streaming provider catalog are currently in German (`de-DE` / Germany). The HTML document declares `lang="de"` so browser translation works out of the box. See [CONTEXT.md](CONTEXT.md) for definitions of the German UI terms.

## What it does

- **Tonight (*Heute Abend*).** Up to three picks for any combination of local profiles, shaped by mood, runtime, release year, streaming subscriptions (JustWatch DE via TMDB), occasion presets, and hard filters (must/avoid genres, minimum rating, original language, FSK age rating, content keywords, ended series, rewatch seen movies).
- **Evening Pot (*Abend-Topf*) and Leftovers (*Restetopf*).** Toss candidate films and series into a shared pot with fast autocomplete, set mood, time cap, no-gos, and personal boost stamps, pick a winner with instant client-side tuning and series evening portions, and keep runners-up in the leftover pot instead of treating them as rejections.
- **Separate taste, progress, and reactions.** Ratings (`1.0` to `10.0` in `0.1` steps plus notes), voluntary series progress (including one-click "caught up to latest aired episode"), shared series reservations (*Gemeinsam reservieren*), a shared watchlist (*Merkliste*), three-level declines (*not tonight*, fading *rather not* over 8 weeks, reversible *veto*), and occasional rediscovery every 5th round.

## External databases and services

Out of the box, whats-tube runs offline with 14 starter titles and manually added entries. To search real films and series, load posters, check German streaming availability, or add external ratings and AI ranking, connect one or more of the services below.

| Service | What it provides | Setup |
| --- | --- | --- |
| **TMDB** (`TMDB_READ_TOKEN`) | Live search, posters, metadata, trailers, and German streaming availability (JustWatch) | Strongly recommended. Copy the free **v4 API Read Access Token** (not the v3 key) from [TMDB API settings](https://www.themoviedb.org/settings/api) ([docs](https://developer.themoviedb.org/docs/getting-started)). |
| **OMDb** (`OMDB_API_KEY`) | IMDb and Rotten Tomatoes ratings alongside TMDB scores (requires TMDB) | Optional. Request a key on the [OMDb API key page](https://www.omdbapi.com/apikey.aspx) and confirm the activation email. |
| **Microsoft-Decision-1.1** (`DECISION_*`) | AI-assisted ranking for *Heute Abend* and *Abend-Topf* via Microsoft Foundry | Optional. Follow the [Microsoft-Decision-1.1 setup guide](docs/decision-setup.md) (API key or local `az` CLI / Entra). |

Copy [.env.example](.env.example) to `.env` (or [compose.override.example.yaml](compose.override.example.yaml) to `compose.override.yaml`), add your keys, and recreate the container:

```bash
docker compose up -d --force-recreate whats-tube
```

See [docs/configuration.md](docs/configuration.md) for all 16 environment variables, Docker `*_FILE` secrets, privacy details, LAN/reverse-proxy access, backups, restore, and tests.

## Security and data persistence

Do not expose whats-tube directly to the public internet. There is no user authentication, and anyone who can reach the app can read and edit all profiles, ratings, and notes. Both `npm start` and `compose.yaml` bind to `127.0.0.1:4317` by default; for household access across devices, put it behind Tailscale Serve or a LAN-only reverse proxy and set `ALLOWED_HOSTS`.

Your SQLite database lives in `./data/whats-tube.sqlite` on the host, so `docker compose down -v` never deletes your data. Daily consistent SQLite snapshots are written to `./backups` (14 kept).

## Data sources and attribution

- [TMDB API](https://developer.themoviedb.org/docs/getting-started)
- [JustWatch availability via TMDB](https://developer.themoviedb.org/reference/movie-watch-providers)
- [OMDb API](https://www.omdbapi.com/)
- [Microsoft Decision API](https://learn.microsoft.com/en-us/azure/foundry/foundry-models/how-to/use-foundry-models-microsoft-decision)

This product uses the TMDB API but is not endorsed or certified by TMDB.
Streaming availability data is provided by JustWatch. Provider terms and attribution rules apply.

## License

[MIT](LICENSE)
