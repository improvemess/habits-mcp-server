# Deployment

This guide runs habits-mcp-server as a Docker container with a persistent volume. The image is
published as `ghcr.io/improvemess/habits-mcp-server`.

## What you need

- A host with Docker.
- A public **https** name for the instance (for example `https://habits-mcp.example.com`) and a
  reverse proxy that terminates TLS. OAuth clients such as Claude.ai require https; plain http is
  only accepted for `localhost`.
- A persistent directory or Docker volume for the encrypted vault files.
- A random secret for `JWT_SECRET`, for example `openssl rand -base64 48`.

## How the image is set up

- Runs as the unprivileged user `app` (not root).
- `DATA_DIR=/data` and `VOLUME /data`: the directory belongs to `app` and is created with mode
  `700`. A fresh named volume inherits that ownership.
- Listens on `PORT` (default `3000`).
- `HEALTHCHECK` calls `GET /health` every 30 seconds.

## docker run

```bash
docker volume create habits-mcp-data

docker run -d --name habits-mcp \
  --restart unless-stopped \
  -p 127.0.0.1:3000:3000 \
  -v habits-mcp-data:/data \
  -e JWT_SECRET="$(cat /path/to/jwt-secret)" \
  -e PUBLIC_BASE_URL=https://habits-mcp.example.com \
  -e TRUST_PROXY=1 \
  ghcr.io/improvemess/habits-mcp-server:latest
```

Check it:

```bash
docker inspect -f '{{.State.Health.Status}}' habits-mcp   # healthy
curl -fsS http://127.0.0.1:3000/health
docker exec habits-mcp id                                 # uid is not 0
```

If you use a **bind mount** instead of a named volume, the host directory must be writable for the
container user (uid `100`, gid `101` in the Alpine based image):

```bash
mkdir -p /srv/habits-mcp/data
sudo chown 100:101 /srv/habits-mcp/data
sudo chmod 700 /srv/habits-mcp/data
# then: -v /srv/habits-mcp/data:/data
```

## docker compose

```yaml
services:
  habits-mcp:
    image: ghcr.io/improvemess/habits-mcp-server:latest
    restart: unless-stopped
    environment:
      JWT_SECRET: ${JWT_SECRET:?set JWT_SECRET in .env}
      PUBLIC_BASE_URL: https://habits-mcp.example.com
      TRUST_PROXY: '1'
    volumes:
      - habits-mcp-data:/data
    ports:
      - '127.0.0.1:3000:3000'

volumes:
  habits-mcp-data:
```

Put `JWT_SECRET=...` into a `.env` file next to the compose file (and keep that file out of
version control and backups that others can read).

### Example: behind Traefik

This is only an example for a typical self-hosting setup with a Traefik instance that already
terminates TLS. Adjust the network, entrypoint and certificate resolver names to your setup.

```yaml
services:
  habits-mcp:
    image: ghcr.io/improvemess/habits-mcp-server:latest
    restart: unless-stopped
    environment:
      JWT_SECRET: ${JWT_SECRET:?set JWT_SECRET in .env}
      PUBLIC_BASE_URL: https://habits-mcp.example.com
      TRUST_PROXY: '1'
    volumes:
      - habits-mcp-data:/data
    networks:
      - traefik
    labels:
      - traefik.enable=true
      - traefik.docker.network=traefik
      - traefik.http.routers.habits-mcp.rule=Host(`habits-mcp.example.com`)
      - traefik.http.routers.habits-mcp.entrypoints=websecure
      - traefik.http.routers.habits-mcp.tls.certresolver=letsencrypt
      - traefik.http.services.habits-mcp.loadbalancer.server.port=3000

volumes:
  habits-mcp-data:

networks:
  traefik:
    external: true
```

No `ports:` entry is needed here: Traefik reaches the container over the shared network.

## Reverse proxy

- **TLS is required.** The server speaks plain http; the proxy terminates TLS. Tokens, connect
  codes and friends sessions must never travel unencrypted.
- Forward the `Host` header unchanged and pass `/mcp`, `/authorize`, `/token`, `/register`,
  `/friend`, `/shares/api/*`, `/.well-known/*` and `/health` through. Do not cache responses.
- Set `TRUST_PROXY` to the number of proxies in front of the container (usually `1`). Rate limits
  are applied per client address; with `0` all clients behind the proxy would share one address,
  and with a value that is too high clients could spoof their address.
- `PUBLIC_BASE_URL` must be exactly the origin users see (scheme and host, no path). It is the
  issuer of the OAuth tokens.
- Streaming (`/mcp` uses Streamable HTTP): do not enable response buffering on the proxy.

## Environment variables

| Variable              | Required | Description                                                                       |
| --------------------- | -------- | --------------------------------------------------------------------------------- |
| `JWT_SECRET`          | yes      | Source of the keys that encrypt all tokens. Keep it secret and stable.            |
| `PUBLIC_BASE_URL`     | yes      | Public origin, https (http only for localhost), no trailing path.                 |
| `DATA_DIR`            | no       | Vault directory. Set to `/data` in the image; mount the volume there.             |
| `PORT`                | no       | Listen port (default `3000`).                                                     |
| `TRUST_PROXY`         | no       | Number of reverse proxies in front (default `0`).                                 |
| `ALLOWED_SHARE_HOSTS` | no       | Comma-separated habits-server host names users may add (empty = any public host). |

Limits and retention settings (blob retention, cleanup interval, shares per blob, maximum blob
size) are described in the configuration table of the [README](../README.md), where they are
listed when your version supports them. Do not rely on a setting that your running version does
not list.

## Backups

The files in `/data` (`<blobId>.vault`) are **ciphertext only**: AES-256-GCM encrypted lists of
shares, named by an id derived from the connect code. A copy of the directory reveals neither
share keys nor habits without a user's connect code. It still deserves ordinary care, because
someone who has the files can delete or roll back them.

- Back up the directory (volume snapshot, `tar`, restic, ...). Files are replaced atomically, so
  a copy of a running instance is consistent per file.
- Example for a named volume:

  ```bash
  docker run --rm -v habits-mcp-data:/data:ro -v "$PWD":/backup alpine \
    tar czf /backup/habits-mcp-data.tgz -C /data .
  ```

- Restoring means putting the files back into `/data` (with the owner `100:101`) and starting
  the container. Users do not have to do anything.
- Do **not** back up `JWT_SECRET` in the same place as the vault files.

## Secret rotation

Changing `JWT_SECRET` invalidates **all** access tokens, refresh tokens, sessions and pending
logins at once, because they are encrypted with keys derived from it. The vault files are not
affected, since they are encrypted with a key derived from each user's connect code.

1. Generate a new secret and set it in your environment or secret store.
2. Restart the container.
3. Every user reconnects the client (Claude.ai or Claude Code) and enters their existing connect
   code on the consent page. No data is lost and no shares have to be added again.

Rotate if the secret may have leaked, and consider doing it regularly. Tell your users beforehand.

## Upgrades

1. Pull the new image: `docker pull ghcr.io/improvemess/habits-mcp-server:<version>`.
2. Recreate the container (`docker compose up -d`, or `docker rm -f` and `docker run` again).
   The volume is reused, so blobs and users stay as they were.
3. Check `docker inspect -f '{{.State.Health.Status}}' habits-mcp` and the logs.

Pin a version tag instead of `latest` if you want to control when changes arrive. Pending
OAuth logins (authorization codes live in memory for 5 minutes) are dropped by a restart; users
just start the connect again. The CHANGELOG lists breaking changes.

## Troubleshooting

- `EACCES` or `Permission denied` on `/data`: the directory is not writable for uid `100`.
  Fix the owner (see the bind mount example above).
- The container exits with `Missing required environment variable`: set `JWT_SECRET` and
  `PUBLIC_BASE_URL`.
- OAuth clients fail to connect: check that `PUBLIC_BASE_URL` matches the public address and that
  the proxy serves valid TLS.
