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
| `warm.sh` | Warms Cloudflare's cache after a deploy: the opening view first, then every zoomed-out (z0-8) legality tile of the region; then verifies repeat requests are cache HITs. Also run daily by `orescout-warm.timer`. |
| `tile_bench.sh` | Opening-view tile benchmark for N simultaneous visitors. **Load warning:** public use only after `warm.sh` passed (`--warm-verified`). |
| `lib/http_check.py`, `lib/tiles.py` | Strict status + single `Cache-Control` check (release gate); tile lists for warming and the benchmark. |
| `verify_release.sh` | **Server and laptop.** Read-only release checks against an explicitly named stack. Run before the tunnel starts and after every deploy or rollback. |
| `lib/mvt_check.py` | Decodes a vector tile (used by the checks and the probe). |
| `rehearse.sh` | **Laptop.** Full local rehearsal: `verify_release.sh` plus failure simulations and a rollback drill, isolated from the dev stack. |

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
- Geoapify: set usage alerts or a hard quota in the provider account. The API's own daily budget
  is a guard, not a meter (it restarts at zero after a restart).
- The server needs `python3` and `curl` for the checks (both ship with Ubuntu Server).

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
./deploy/vm/rehearse.sh check       # every gate must pass (includes verify_release.sh)
./deploy/vm/rehearse.sh down        # deletes the rehearsal volume (asks first)
```

## 3. Provision (owner, in the dashboards)

1. **VM:** x86 (the PostGIS image is amd64-only), Ubuntu 24.04 LTS, ≥8 GB RAM, ≥160 GB disk, your
   SSH key, **provider backups on**. Chosen: **AWS Lightsail**, Oregon, Linux General Purpose 8 GB,
   dual-stack (public IPv4). On Lightsail also:
   - **attach a static IP** (free while attached) so the address survives a stop/start;
   - turn on **automatic snapshots**;
   - set an **AWS Budgets** alert (e.g. $50/month).
2. **Provider firewall:** inbound TCP 22 from your IP only. Nothing else inbound. On Lightsail
   (instance → Networking), a dual-stack instance has **IPv4 and IPv6** rules; check both (newer
   consoles show them in one table with "Any IPv4 or IPv6 address"):
   - delete HTTP (80) and HTTPS (443) for both address families;
   - SSH (22): Custom source = your IP only (e.g. `203.0.113.7/32`); no `0.0.0.0/0`, no `::/0`;
   - untick "Lightsail browser SSH client" (IPv4 and IPv6) unless you want it.

   Then test from your laptop: each of these must print `000` (no answer):
   `for p in 80 443 5432 7800; do curl -q -s -o /dev/null -m 5 -w "$p %{http_code}\n" http://<static IP>:$p/; done`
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

First login: on Lightsail the user is `ubuntu` (root login and passwords are already off):
`ssh -i ~/.ssh/orescout_lightsail ubuntu@<static IP>`, then `sudo -i`.

```bash
# as root (sudo -i), after first SSH in
adduser --disabled-password --gecos "" orescout
usermod -aG sudo orescout
# Copy the key from the login user. On Lightsail, root's own authorized_keys only prints
# "Please login as ubuntu", so it must not be copied.
mkdir -p /home/orescout/.ssh && cp /home/ubuntu/.ssh/authorized_keys /home/orescout/.ssh/
chown -R orescout:orescout /home/orescout/.ssh && chmod 700 /home/orescout/.ssh
passwd orescout                                    # sudo password (yours, in your password manager)

# SSH: keys only, no root login. OpenSSH keeps the FIRST value it reads and includes
# sshd_config.d/*.conf in name order, so the file is named 01- to come before the image's own.
printf 'PasswordAuthentication no\nPermitRootLogin no\nKbdInteractiveAuthentication no\n' > /etc/ssh/sshd_config.d/01-orescout.conf
sshd -t && systemctl restart ssh
# Check the EFFECTIVE settings: all three must print "no".
sshd -T | grep -E '^(passwordauthentication|permitrootlogin|kbdinteractiveauthentication) '
# KEEP this session open and test `ssh orescout@…` from a NEW terminal window before closing it.

# 2 GB swap: a safety margin for image builds and Postgres (Lightsail images ship with none)
fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
echo '/swapfile none swap sw 0 0' >> /etc/fstab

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

Reconnect as `orescout` (`ssh -i ~/.ssh/orescout_lightsail orescout@<static IP>`) before
continuing. Check that `ssh root@…` is refused.

## 5. First deploy

The order matters. Nothing is public until step 6, and step 6 happens only after step 5 passes.

| Step | What | Where |
|---|---|---|
| 1 | Build the production images | `dcp build` |
| 2 | Initialise PostgreSQL on a new volume | `dcp up -d postgres` |
| 3 | Restore and verify the seed | `./seed.sh` |
| 4 | Start the internal services (no tunnel) | `dcp up -d pg_tileserv api caddy` |
| 5 | Production-safe verification | `./verify_release.sh …` must end `0 failed` |
| 6 | Start Cloudflare Tunnel (**the site is now public**) | `dcp --profile public up -d cloudflared` |
| 7 | Public checks: Cloudflare, browser, phone, performance | the launch checklist below |
| 8 | Share the link | only when every box below is ticked |

```bash
git clone https://github.com/maxrubenmiller/orescout.git /opt/orescout
cd /opt/orescout && git checkout <merged commit SHA>
cd deploy/vm
cp .env.example .env && chmod 600 .env
nano .env        # YOU type every value. APP_REVISION = git rev-parse --short=12 HEAD; RELEASE_ID = from release.env
```

> **Before starting anything, check you have set these real values yourself:**
> the **Geoapify key**, the **API key** (`ORESCOUT_API_KEY`) and the **app DB password**
> (`ORESCOUT_APP_DB_PASSWORD`), plus `POSTGRES_PASSWORD`, `TILESERV_DB_PASSWORD`, `PUBLIC_ORIGIN`,
> `TUNNEL_TOKEN` and (optional) the Esri map key `VITE_ESRI_API_KEY`. The API refuses to start in
> Production with a missing key, the dev key, the `postgres` account or a development database
> password.

```bash
# 1-2
dcp build                                    # orescout/api:<APP_REVISION>, orescout/web:<APP_REVISION>-<RELEASE_ID>
dcp up -d postgres                           # first boot runs db/01..03 on a NEW volume
# 3: fetch the seed from B2 into ~/seed/<release-id>/ (seed.dump + manifest.json), then:
./seed.sh ~/seed/<release-id>                # verifies, rotates role passwords, migrates, restores, checks
# 4
dcp up -d pg_tileserv api caddy              # internal only, nothing public yet
dcp ps                                       # all healthy
# 5
./verify_release.sh --project orescout-prod --env-file .env \
    --manifest ~/seed/<release-id>/manifest.json --base http://172.30.10.3
```

`verify_release.sh` is read-only and stops nothing. It refuses to run unless the named project's
database is on the `.env` release, so it can't test the wrong stack. It reaches the gateway at its
fixed private address (`172.30.10.3`), so no port is opened. It checks: the target and release
identity (database, `/meta`, the running image tags and the page's revision tag), every seeded table
against the manifest, the claims snapshot date, Postgres and pg_tileserv health, the 52 Tier-B
golden coordinates through the gateway, display sync, strict tile publication (internal catalog
included), a known tile decoded as a real vector tile, tile cache headers and the tile allow-list,
pins blocked at the gateway and in the API, the API surface, the web headers, and that no
container publishes a host port. The failure simulations (BLM down, tile server down, rate-limit
exhaustion) stay in `rehearse.sh` and never run on the server.

When it ends `0 failed`, **go public:**

```bash
# 6
dcp --profile public up -d cloudflared       # the site is live as soon as this connects
```

**Before warming:** record the first, cold visit (empty Cloudflare cache) as the checklist's cold
measurement. Then warm the cache and do the remaining visits:

```bash
./warm.sh                                    # opening view first, then all z0-8 legality tiles (~10-15 min)
```

It must end `✓ warm.sh passed`: every tile 200 and at least 18 of the 20 verification repeats a
cache `HIT`. A failure here means Cloudflare is not caching (check the `Cache-Control` the gateway
sends and the Cloudflare cache rules) and blocks sharing the link.

Then install the daily re-warm. Once the cache is warm its requests are almost all edge HITs; its
line "already cached before this run" in `journalctl -u orescout-warm` measures how much Cloudflare
kept since the previous run:

```bash
sudo cp systemd/orescout-warm.* /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now orescout-warm.timer
```

After 14 days: at **95% or more** retained, make it weekly (`sudo systemctl edit orescout-warm.timer`,
see the comment in the unit); below **80%**, keep it daily and note the pattern.

**Benchmark (bounded).** After `warm.sh` has passed, two simultaneous visitors' opening views must
all return 200 with p90 ≤ 1 s:

```bash
./tile_bench.sh --base https://orescout.dev --visitors 2 --warm-verified
./tile_bench.sh --base http://172.30.10.3                    # private gateway: origin time, no edge
```

Then the two-browser navigation benchmark, from a laptop (needs `npm ci` and
`npx playwright install chromium` in `web/`). Two real browsers turn on the optional overlays and
zoom, pan, reverse and return; it reports time to drawn coverage per step, failures and recoveries,
browser-cache reuse on revisits, and whether the same camera renders the same after the round trip:

```bash
cd web && node scripts/diag/bench_navigation.mjs --url https://orescout.dev --warm-verified --visitors 2 --runs 2
```

Targets: opening median ≤ 3 s, zoom-9 handover p90 ≤ 1.5 s (provisional), 0 unexplained gaps,
0 unrecovered failed tiles, 0 legality tiles fetched over the network on the revisit steps.

Never run either tool against a cold public cache: on 2027-01-02 two cold visitors' worth returned 22 of 48
tiles as HTTP 500 (the tile server's 30 s database timeout). Capacity tests on production need the
owner's explicit OK and a planned window.

Install the probe (fill `HEALTHCHECK_PING_URL` in `.env` first):

```bash
sudo cp systemd/orescout-probe.* /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now orescout-probe.timer
./probe.sh                                   # prints "ok: …" and pings Healthchecks.io
```

Then work through the launch checklist (step 7) before sharing the link (step 8).

## Launch checklist (go / no-go)

Every box ticked before the URL goes to anyone. Copy it into the release log notes.

**Release (step 5)**
- [ ] `verify_release.sh` ends `0 failed` on the server. *(A false GREEN in public is the worst outcome.)*
- [ ] The release log below has the date, `APP_REVISION`, `RELEASE_ID` and the seed's B2 path.

**Public edge (after step 6)**
- [ ] `https://orescout.dev/api/v1/pins` returns 404. The browser's network tab shows no pin requests.
- [ ] `https://orescout.dev/tiles/index.json` returns 404.
- [ ] Origin closed: from outside, the VM's IP refuses 80, 443, 5432 and 7800. Only SSH from your IP answers.
- [ ] Rate limits: two networks (home Wi-Fi and a phone hotspot) get separate limits. A forged
      `X-Forwarded-For` doesn't change your limit.
- [ ] Caching: a repeated tile request shows `cf-cache-status: HIT`. API responses show `BYPASS` or `DYNAMIC`.
- [ ] Headers: the page has the `noindex` meta tag and responses carry `X-Robots-Tag`.

**Browser (desktop)**
- [ ] A known restricted point and a known open point show the right verdict on the live map.
- [ ] Pan, zoom, search and overlays work. The app is still usable when search is unavailable.
- [ ] Acknowledgement notice, About panel, map attribution and the "Click the map" hint are shown.
- [ ] Claims overlay: shows "snapshot from <date>, not live". No age warning in snapshot mode.

**First visit (recruiter view)**
- [ ] Opening view: Nevada overview (−117°, 39°, zoom 6). Desktop screenshot saved.
- [ ] Speed: five fresh-browser visits at 1366 × 768 on the same connection, measured from navigation
      to a basemap with the default legality overlay drawn and ready for a click (a screen
      recording or browser trace; a page-load event or blank basemap doesn't count). Record:
      - order: start the tunnel → the first visit, before `./warm.sh` (cold: empty Cloudflare
        cache) → `./warm.sh` → the remaining fresh-browser visits (warm). A fresh browser profile
        clears only the browser's cache, not Cloudflare's, so the cold number exists only once;
      - cold load and cached load, recorded separately;
      - all five times and the median, against the **3 s median** target;
      - the time to a usable map, the initial tile requests and their `cf-cache-status`;
      - the acknowledgement notice's delay, separately;
      - the slowest requests and any remaining bottleneck.
      A miss means reviewing the slowest requests before adding infrastructure. A blank or failed
      overlay blocks release.

**Phone**
- [ ] On one portrait phone: open the link, clear the notice, see the map, tap a point, read and
      close the verdict.

**Monitoring and recovery**
- [ ] UptimeRobot checks the site. Healthchecks.io receives the probe's pings, and a simulated
      failure (`dcp stop pg_tileserv`, wait for the alert, `dcp start pg_tileserv`) reaches you.
- [ ] Geoapify dashboard: usage alerts or a hard quota set in the provider account (the API's own
      daily budget resets on restart, so it is a guard, not a meter).
- [ ] Provider backups enabled. The seed and manifest are in B2. The restore drill has been done once.
- [ ] Rollback is possible: the previous release's images are still present (`docker images orescout/*`).

## 6. Day-2 operations

| Task | Command |
|---|---|
| Status | `dcp ps` · `dcp logs --tail=200 <service>` |
| Restart one service | `dcp restart <service>` |
| Take the site offline (keep everything running) | `dcp stop cloudflared` |
| Deploy a new app commit (same data) | see below |
| Disk | `df -h /` · `docker system df` · `docker images orescout/*` |
| Clean up | `docker image prune` (untagged only). **Never** `docker system prune -a` or `volume prune`: they delete rollback images and the database. |

**Deploy a new app commit (same data).** Images are tagged by commit: the API as
`orescout/api:<APP_REVISION>` and the gateway (web app + Caddy) as
`orescout/web:<APP_REVISION>-<RELEASE_ID>`. A new commit therefore never overwrites the previous
images, and `docker image prune` never removes them.

```bash
git fetch && git checkout <new sha>
nano .env                                    # APP_REVISION = git rev-parse --short=12 HEAD
dcp build && dcp up -d api caddy
./verify_release.sh --project orescout-prod --env-file .env \
    --manifest ~/seed/<release-id>/manifest.json --base http://172.30.10.3
```

Then `./warm.sh` (tile URLs are unchanged, so this is quick and mostly HITs). Record it in the
release log.

**Cache purge rule.** Tile URLs carry the release id, so new data gets new URLs automatically. But a
change that alters tile **bytes without a new release id** (a new `pg_tileserv` image, or changed
tile SQL/views) would leave Cloudflare serving the old tiles for up to 30 days (`s-maxage`). After such
a deploy: Cloudflare dashboard → orescout.dev → Caching → Configuration → **Purge Everything**, then
`./warm.sh`.

**Rollback (app).** Put the previous commit back. Nothing is rebuilt: both of its images are
still on the server.

```bash
git checkout <previous sha>
nano .env                                    # APP_REVISION = the previous value from the release log
dcp up -d --no-build api caddy
./verify_release.sh --project orescout-prod --env-file .env \
    --manifest ~/seed/<release-id>/manifest.json --base http://172.30.10.3
```

`verify_release.sh` confirms that the API image, the gateway image and the page's revision tag
are all back on the previous commit. `rehearse.sh rollback-drill <commit>` rehearses this whole
sequence locally (A → B → A, then a prune).

**New data release:** v1's data is a frozen snapshot. A new release means a new seed into a **new
volume**, never an in-place reseed. The tile URLs carry the release id, so cached tiles from the old
release are never served for new data. The safe, scheduled procedure (new volume, verify, switch,
keep the old one for rollback), plus the nightly claims job, is PR 2. Until it exists, don't refresh
data on the server.

### Monthly routine (~30 min)

1. `sudo apt-get update && sudo apt-get -y upgrade`. Reboot if `/var/run/reboot-required` exists,
   then `dcp ps` and `./probe.sh`.
2. Merge Dependabot image updates on GitHub, then deploy that commit (above).
3. `docker image prune`. Check `df -h /` is under 70%. Keep at least the current and previous
   release's images. To free space, remove older ones by name (`docker rmi orescout/api:<old>`).
4. Geoapify dashboard: usage well under the plan's allowance, alerts and quota still set. The API's
   daily budget (`GEOCODE_DAILY_BUDGET`) is in memory and restarts at zero after a restart or
   deploy, so the provider's limit is the real ceiling.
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

Images: `orescout/api:<APP_REVISION>` and `orescout/web:<APP_REVISION>-<RELEASE_ID>`.

| Date | APP_REVISION | RELEASE_ID | Seed (B2 path) | verify_release | Notes |
|---|---|---|---|---|---|
| | | | | | |
