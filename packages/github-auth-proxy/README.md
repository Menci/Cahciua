# `@cahciua/github-auth-proxy`

Standalone host-side HTTPS `CONNECT` proxy that injects per-organization and fallback GitHub Personal Access Tokens (PATs) strictly outside sandboxed containers so `git` and `gh` work transparently against private repositories without exposing any credentials inside the sandbox.

## How It Works

1. The proxy listens on a host-local interface (such as the Docker bridge gateway `172.17.0.1:18080`).
2. Only `github.com`, `api.github.com`, `raw.githubusercontent.com`, and `uploads.github.com` are TLS-terminated with a local leaf certificate signed by a private CA. All other public HTTPS destinations (such as GitHub release/Actions CDN redirects on `objects.githubusercontent.com` or Azure Blob Storage) are blind-tunneled over raw TCP without TLS interception or auth headers; private/loopback IPs and non-443 ports are rejected.
3. Every incoming client `Authorization` header (e.g. a placeholder `GH_TOKEN=proxy-managed`) is stripped before routing. The proxy selects a token by owner (case-insensitive) from `orgs`, falling back to `fallback`:
   - `github.com`: extracts `<owner>` from `/<owner>/<repo>...`. Read discovery (`GET /info/refs?service=git-upload-pack`) tries anonymous first and retries with `Basic x-access-token:<PAT>` on `401`/`404`, caching repo visibility for the following `POST /git-upload-pack` so fine-grained PATs scoped to selected repositories never break public clones. Push (`git-receive-pack`) injects auth immediately.
   - `api.github.com` & `uploads.github.com`: extracts `<owner>` from REST paths (`/repos/<owner>`, `/orgs/<owner>`, `/users/<owner>`, `/search?q=...`) and from `POST /graphql` request bodies (`variables.owner`, `org`, `nameWithOwner`, `query`, inline `repository(owner: ...)`), injecting `Bearer <PAT>`.
   - `raw.githubusercontent.com`: tries anonymous first on `GET`/`HEAD` and retries with `Bearer <PAT>` on `401`/`404`.
4. Permissions are governed solely by each PAT configured on GitHub; the proxy imposes no artificial read-only restriction.

## Setup

### 1. Generate Local CA & Leaf Certificate

```bash
pnpm --filter @cahciua/github-auth-proxy init-certs --dir ./data/github-auth-proxy/certs
```

This creates:
- `ca.crt` (public CA certificate to install into the container)
- `ca.key` (`0600`, stays on the host)
- `github-leaf.crt` & `github-leaf.key` (`0600`, used by the proxy)

### 2. Write Configuration

Copy `packages/github-auth-proxy/config.example.yaml` to a host-only path (mode `0600`, e.g. `./data/github-auth-proxy/config.yaml`):

```yaml
listen:
  host: "172.17.0.1"
  port: 18080

tls:
  certPath: "./certs/github-leaf.crt"
  keyPath: "./certs/github-leaf.key"

# Fallback token for ownerless queries (`gh auth status`, GraphQL `viewer`)
# and owners not listed in `orgs`.
fallback: "github_pat_..."

# Per-owner (GitHub user or organization) tokens (case-insensitive).
orgs:
  my-user: "github_pat_..."
  my-org: "github_pat_..."
```

Both `fallback` and `orgs` values support `${ENV_VAR}` and `${ENV_VAR:-default}` substitution (loading an optional `.env` beside the config file).

### 3. Run Under `systemd`

Create `/etc/systemd/system/github-auth-proxy.service` (adjust `WorkingDirectory`, Node path, and `--config` path to your host layout):

```ini
[Unit]
Description=GitHub Auth Proxy
After=network-online.target docker.service
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/cahciua
ExecStart=/usr/bin/env pnpm --filter @cahciua/github-auth-proxy start -- --config ./data/github-auth-proxy/config.yaml
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

Then enable and start the service:

```bash
systemctl daemon-reload
systemctl enable --now github-auth-proxy.service
```

After editing tokens in `config.yaml`, reload with `systemctl restart github-auth-proxy.service`.

### 4. Configure the Sandbox Container

1. **Trust the local CA public cert** (never copy `ca.key` into the container):
   ```bash
   docker cp ./data/github-auth-proxy/certs/ca.crt <container>:/usr/local/share/ca-certificates/github-auth-proxy.crt
   docker exec <container> update-ca-certificates
   ```
2. **Route `git` for `github.com` through the proxy** (in `/root/.gitconfig`):
   ```ini
   [http "https://github.com"]
     proxy = http://172.17.0.1:18080
   [url "https://github.com/"]
     insteadOf = git@github.com:
     insteadOf = ssh://git@github.com/
   ```
3. **Wrap `gh` so only `gh` uses `HTTPS_PROXY` and a placeholder token** (leaving `apt`, `npm`, `pip`, `curl`, etc. unaffected):
   ```sh
   # /usr/local/bin/gh (chmod +x, wrapping /usr/bin/gh)
   #!/bin/sh
   export HTTPS_PROXY="http://172.17.0.1:18080"
   export GH_TOKEN="proxy-managed"
   exec /usr/bin/gh "$@"
   ```

Verify from inside the container:

```bash
git ls-remote https://github.com/<owner>/<private-repo>.git HEAD
gh pr list -R <owner>/<private-repo>
```
