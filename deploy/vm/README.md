# OreScout public demo: single-VM deployment

A read-only portfolio demo on one Linux VM behind Cloudflare Tunnel. Visitors open the site without
signing in. Saved pins are switched off in the UI, at the gateway and in the API. The legality engine
(`db/02_classifier.sql`, `AssessmentService`) is the same code that runs locally.

```
Browser ─HTTPS─▶ Cloudflare (TLS, cache, rate limit) ─Tunnel─▶ cloudflared ─▶ Caddy :80
                                                     ├─ /            static web app
                                                     ├─ /api/v1/*    API (allow-listed GETs; key added here)
                                                     └─ /tiles/<release>/…  pg_tileserv (allow-listed layers)
                                                     Postgres + PostGIS: internal network only
```

Nothing listens on the VM's public address except SSH from your IP. The demo goes public when
`cloudflared` starts, and not before.

| File | Purpose |
|---|---|
| `docker-compose.prod.yml` | The production stack. Every command below uses it. |
| `.env.example` | Every variable, with no values. On the server: copy to `.env`, `chmod 600`. |
| `caddy/` | Gateway image: builds the web app for this release + the Caddyfile. |
| `export_seed.sh` | **Laptop.** Dumps the serving tables + metadata and writes a manifest. |
| `seed.sh` | **Server.** Seeds a freshly initialised database and verifies it. |
| `probe.sh`, `systemd/` | 5-minute internal probe → Healthchecks.io. |
| `warm.sh` | Warms Cloudflare's cache for the opening view after a deploy. |
| `rehearse.sh` | **Laptop.** Full local rehearsal + release gates, isolated from the dev stack. |

Conventions: run commands from `/opt/orescout/deploy/vm` as the `orescout` user. The alias saves
typing:

```bash
alias dcp='docker compose -f docker-compose.prod.yml'
```

---

## 1. Before you start (owner)

- Domain on Cloudflare (DNS active); VM provider account with your SSH public key; B2 bucket;
  Geoapify production key; UptimeRobot and Healthchecks.io accounts.
- Secrets generated and saved in your password manager (never in chat or the repo):
  `POSTGRES_PASSWORD`, `ORESCOUT_APP_DB_PASSWORD`, `TILESERV_DB_PASSWORD` (`openssl rand -hex 32`),
  `ORESCOUT_API_KEY` (`openssl rand -base64 36`), the Geoapify key, and later the tunnel token.
- Optional: Esri ArcGIS Location Platform key (basemap privilege only, referrer = your domain).

## 2. Produce the seed (laptop)

```bash
./deploy/vm/export_seed.sh          # read-only against the dev DB; refuses a mid-rebuild DB
```

This writes `backups/seed/<release-id>/` containing `seed.dump`, `manifest.json` and `release.env`.
Check the manifest (row counts, `claims_as_of`, PAD-US version), then upload the folder to B2. The
B2 copy is also the long-term record of what was deployed.

Rehearse it locally before anything goes to the server:

```bash
./deploy/vm/rehearse.sh up backups/seed/<release-id>
./deploy/vm/rehearse.sh check       # every gate must pass
./deploy/vm/rehearse.sh down        # deletes the rehearsal volume (asks first)
```

## 3. Provision (owner, in the dashboards)

1. **VM:** Ubuntu 24.04 LTS, ≥8 GB RAM, ≥160 GB disk, your SSH key, **provider backups on**.
2. **Provider firewall:** inbound TCP 22 from your IP only. Nothing else inbound.
3. **Cloudflare Zero Trust → Networks → Tunnels → Create** `orescout`. Choose *Docker*, copy only
   the token into your password manager. Public hostname: `orescout.<domain>` → service
   `http://caddy:80`.
4. **Cloudflare (domain):**
   - SSL/TLS: Always Use HTTPS on, minimum TLS 1.2.
   - Caching → Tiered Cache: **Smart Tiered Cache** on.
   - Cache Rules: *Eligible for cache, respect origin TTL* when the URI path starts with `/tiles/`
     and ends with `.pbf`. *Bypass cache* for `/api/`.
   - Rate limiting rule (free plan: one rule): the tile path, threshold above measured normal
     pan/zoom bursts. Test it after the tunnel connects, before sharing the link.
5. **Geoapify:** restrict the production key to the VM's public IP.

## 4. Server setup (once)

```bash
# as root, after first SSH in
adduser --disabled-password --gecos "" orescout
usermod -aG sudo orescout
mkdir -p /home/orescout/.ssh && cp ~/.ssh/authorized_keys /home/orescout/.ssh/
chown -R orescout:orescout /home/orescout/.ssh && chmod 700 /home/orescout/.ssh
passwd orescout                                    # sudo password (yours, in your password manager)

# SSH: keys only, no root login
sed -i 's/^#\?PasswordAuthentication .*/PasswordAuthentication no/; s/^#\?PermitRootLogin .*/PermitRootLogin no/' /etc/ssh/sshd_config
systemctl restart ssh

apt-get update && apt-get -y upgrade
apt-get install -y unattended-upgrades git python3
dpkg-reconfigure -f noninteractive unattended-upgrades

# Docker Engine + Compose plugin (official repository)
install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo $VERSION_CODENAME) stable" > /etc/apt/sources.list.d/docker.list
apt-get update && apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
usermod -aG docker orescout
mkdir -p /opt/orescout && chown orescout:orescout /opt/orescout
```

Reconnect as `orescout` before continuing. Check that `ssh root@…` is refused.

## 5. First deploy

```bash
git clone https://github.com/maxrubenmiller/orescout.git /opt/orescout
cd /opt/orescout && git checkout <merged commit SHA>
cd deploy/vm
cp .env.example .env && chmod 600 .env
nano .env        # YOU type every value. APP_REVISION = the commit; RELEASE_ID = from release.env
```

> **Before starting anything, check you have set these real values yourself:**
> the **Geoapify key**, the **API key** (`ORESCOUT_API_KEY`) and the **app DB password**
> (`ORESCOUT_APP_DB_PASSWORD`), plus `POSTGRES_PASSWORD`, `TILESERV_DB_PASSWORD`, `PUBLIC_ORIGIN`
> and `TUNNEL_TOKEN`. The API refuses to start in Production with a missing key, the dev key, the
> `postgres` account or a development database password.

```bash
dcp build                                    # api + gateway images for this commit/release
dcp up -d postgres                           # first boot runs db/01..03 on a NEW volume
# fetch the seed from B2 into ~/seed/<release-id>/ (seed.dump + manifest.json), then:
./seed.sh ~/seed/<release-id>                # verifies, rotates role passwords, migrates, restores, checks
dcp up -d pg_tileserv api caddy              # internal only, nothing public yet
dcp ps                                       # all healthy
dcp exec -T caddy wget -qO- http://127.0.0.1/api/v1/health      # checks.postgis + checks.tileserv = ok
dcp exec -T caddy sh -c 'wget -S -qO- http://127.0.0.1/api/v1/pins 2>&1 | grep HTTP/'   # 404
```

When those pass, **go public:**

```bash
dcp --profile public up -d cloudflared       # the site is live as soon as this connects
./warm.sh                                    # fill the cache for the opening view
```

Install the probe (fill `HEALTHCHECK_PING_URL` in `.env` first):

```bash
sudo cp systemd/orescout-probe.* /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now orescout-probe.timer
./probe.sh                                   # prints "ok: …" and pings Healthchecks.io
```

Then work through the go/no-go list in `docs/planning/HOSTING_SPEC.md` §8 before sharing the link.

## 6. Day-2 operations

| Task | Command |
|---|---|
| Status | `dcp ps` · `dcp logs --tail=200 <service>` |
| Restart one service | `dcp restart <service>` |
| Take the site offline (keep everything running) | `dcp stop cloudflared` |
| Deploy a new app commit (same data) | `git fetch && git checkout <sha>` → set `APP_REVISION` in `.env` → `dcp build && dcp up -d api caddy` |
| Disk | `df -h /` · `docker system df` |
| Clean up | `docker image prune` (dangling only). **Never** `docker system prune -a` or `volume prune`: they delete rollback images and the database. |

**Rollback (app):** set `APP_REVISION` back to the previous SHA (its image is still local) and run
`dcp up -d api caddy`. Record each release in the log below.

**New data release:** v1's data is a frozen snapshot. A new release means a new seed into a **new
volume**, never an in-place reseed. The tile URLs carry the release id, so cached tiles from the old
release are never served for new data. The safe, scheduled procedure (new volume, verify, switch,
keep the old one for rollback), plus the nightly claims job, is PR 2. Until it exists, don't refresh
data on the server.

### Monthly routine (~30 min)

1. `sudo apt-get update && sudo apt-get -y upgrade`. Reboot if `/var/run/reboot-required` exists,
   then `dcp ps` and `./probe.sh`.
2. Merge Dependabot image updates on GitHub, then deploy that commit (above).
3. `docker image prune`. Check `df -h /` is under 70%.
4. Geoapify dashboard: usage well under the daily allowance.
5. **Restore drill:** restore the seed into a scratch container and check counts:
   ```bash
   docker run -d --name restore-drill -e POSTGRES_PASSWORD=drill postgis/postgis:16-3.4-alpine
   sleep 15 && docker exec restore-drill psql -U postgres -c "CREATE EXTENSION IF NOT EXISTS postgis; CREATE SCHEMA IF NOT EXISTS tiles"
   docker exec -i restore-drill pg_restore -U postgres -d postgres --no-owner --no-acl < ~/seed/<release-id>/seed.dump
   docker exec restore-drill psql -U postgres -tAc "select count(*) from tiles.legality_polygons"   # = manifest
   docker rm -f restore-drill
   ```
6. Confirm provider backups are still running and the B2 seed copy exists.

## Release log

| Date | APP_REVISION | RELEASE_ID | Notes |
|---|---|---|---|
| | | | |
