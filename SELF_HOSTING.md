# Self-hosting The Shared Chronicle

This guide explains how to run The Shared Chronicle on your own computer or server, expose it safely to your group, back it up, update it, and change the DM/admin password.

The application is database-free. Campaign records are stored as JSON and uploaded images are stored as files, so a complete installation only needs Node.js, this repository, and two writable directories.

## Before you begin

Requirements:

- Node.js 20 or newer;
- npm, included with Node.js;
- approximately 200 MB for the application and dependencies, plus space for campaign data, backups, and uploaded artwork;
- outbound HTTPS access if you use D&D Beyond synchronization or the 5etools campaign-book integration.

For an internet-facing installation, also use:

- a domain or subdomain such as `campaign.example.com`;
- a reverse proxy such as Caddy or Nginx;
- HTTPS. Do not send the admin password over plain HTTP on an untrusted network.

## Configuration reference

The application reads configuration from environment variables. A local installation can place these in a `.env` file beside `server.js`. The included systemd service reads `/etc/shared-chronicle.env` instead.

| Variable | Required | Recommended production value | Purpose |
| --- | --- | --- | --- |
| `NODE_ENV` | Production only | `production` | Enables production-safe error behavior and requires an explicit password. |
| `HOST` | No | `127.0.0.1` behind a proxy | Address on which Node listens. Use `0.0.0.0` only for direct LAN access. |
| `PORT` | No | `3000` | Local HTTP port. |
| `ADMIN_PASSWORD` | Yes in production | A long, unique password | Password used by the DM/admin login. |
| `AUTH_SECRET` | Strongly recommended | An independent random value | Signs admin and player session cookies. Do not use the admin password here. |
| `COOKIE_SECURE` | No | `true` when the public address uses HTTPS | Prevents browsers from sending login cookies over HTTP. |
| `DATA_DIR` | No | `/var/lib/shared-chronicle/data` | Contains the index plus each campaign's JSON, uploads and backups. |
| `UPLOAD_DIR` | No | `/var/lib/shared-chronicle/uploads` | Legacy upload location used while migrating older installations. New uploads are campaign-scoped under `DATA_DIR`. |
| `BACKUP_LIMIT` | No | `50` | Initial number of rolling backups retained per campaign; configurable in the Admin Control Panel. |
| `BACKUP_CADENCE_HOURS` | No | `24` | Initial scheduled backup interval; use `0` to disable and adjust it later in the Admin Control Panel. |

Generate an authentication secret with Node.js:

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Use a password manager to generate and store `ADMIN_PASSWORD`. `AUTH_SECRET` should be a different value and normally remains unchanged when the password changes.

## Option 1: host on a trusted home network

This is appropriate when everyone connects through the same trusted network or a private VPN. For normal internet access, use the production VM setup instead.

### Windows

From PowerShell in the application directory:

```powershell
Copy-Item .env.example .env
notepad .env
npm.cmd ci
npm.cmd test
npm.cmd start
```

Use this basic `.env` configuration:

```env
NODE_ENV=production
HOST=0.0.0.0
PORT=3000
ADMIN_PASSWORD=replace-with-a-long-unique-password
AUTH_SECRET=replace-with-a-different-random-secret
COOKIE_SECURE=false
BACKUP_LIMIT=50
BACKUP_CADENCE_HOURS=24
```

Allow inbound TCP port 3000 in the host firewall only for the trusted local network. Other devices can then open `http://SERVER-LAN-IP:3000`.

### Linux or macOS

```bash
cp .env.example .env
nano .env
npm ci
npm test
npm start
```

Use the same trusted-LAN configuration shown above. Keep the terminal running, or configure a service using the production instructions below.

> `COOKIE_SECURE=false` is necessary for plain HTTP, but plain HTTP does not encrypt the admin password. Use this only on a network you trust or behind a private VPN.

## Option 2: production Linux VM with HTTPS

The recommended production layout is:

```text
Internet
   |
HTTPS on ports 443/80
   |
Caddy or Nginx
   |
127.0.0.1:3000
   |
The Shared Chronicle systemd service
   |
/var/lib/shared-chronicle/
```

### 1. Install the application

Install Node.js 20 or newer and Git using your distribution's supported method. Then create a restricted service account and copy or clone the application:

```bash
sudo useradd --system --home /var/lib/shared-chronicle --shell /usr/sbin/nologin shared-chronicle
sudo git clone YOUR_REPOSITORY_URL /opt/shared-chronicle
sudo chown -R shared-chronicle:shared-chronicle /opt/shared-chronicle
sudo install -d -o shared-chronicle -g shared-chronicle /var/lib/shared-chronicle/data
sudo install -d -o shared-chronicle -g shared-chronicle /var/lib/shared-chronicle/uploads
sudo -u shared-chronicle npm --prefix /opt/shared-chronicle ci --omit=dev
sudo -u shared-chronicle npm --prefix /opt/shared-chronicle test
```

If the repository is private, deploy it using your normal private-repository or file-copy workflow instead of placing a personal access token in shell history.

### 2. Create the production environment file

Create `/etc/shared-chronicle.env`:

```env
NODE_ENV=production
HOST=127.0.0.1
PORT=3000
ADMIN_PASSWORD="replace-with-a-long-unique-password"
AUTH_SECRET=replace-with-a-different-random-secret
COOKIE_SECURE=true
DATA_DIR=/var/lib/shared-chronicle/data
UPLOAD_DIR=/var/lib/shared-chronicle/uploads
BACKUP_LIMIT=50
BACKUP_CADENCE_HOURS=24
```

Restrict access to this file:

```bash
sudo chown root:shared-chronicle /etc/shared-chronicle.env
sudo chmod 640 /etc/shared-chronicle.env
```

Do not commit `.env` or `/etc/shared-chronicle.env` to source control.

### 3. Install and start the systemd service

The repository contains a hardened unit at `deploy/shared-chronicle.service`:

```bash
sudo cp /opt/shared-chronicle/deploy/shared-chronicle.service /etc/systemd/system/shared-chronicle.service
sudo systemctl daemon-reload
sudo systemctl enable --now shared-chronicle
sudo systemctl status shared-chronicle
curl http://127.0.0.1:3000/
```

View application logs with:

```bash
journalctl -u shared-chronicle -n 100 --no-pager
journalctl -u shared-chronicle -f
```

### 4. Add HTTPS with Caddy

Caddy is the simplest option because it obtains and renews certificates automatically. Point the domain's DNS record at the server, replace the example domain in `deploy/Caddyfile.example`, and install that configuration as your Caddyfile:

```caddyfile
campaign.example.com {
    encode zstd gzip
    reverse_proxy 127.0.0.1:3000
}
```

Allow inbound TCP ports 80 and 443, then reload Caddy. Leave port 3000 closed externally because the Node service listens only on `127.0.0.1`.

### 5. Or use Nginx

The repository also contains `deploy/nginx.conf.example`. Replace `campaign.example.nl` with the real domain and combine it with your normal TLS/certificate configuration. The proxy must allow requests up to 6 MB and must not buffer the live event stream.

When HTTPS is working, open the public domain, choose a campaign, select **I am the DM**, and sign in with `ADMIN_PASSWORD`.

## Changing the admin password

There is intentionally no password stored in the campaign JSON and no password-change screen in the application. The admin password is controlled by the server configuration.

### systemd/VM installation

1. Open the protected environment file:

   ```bash
   sudoedit /etc/shared-chronicle.env
   ```

2. Replace only the `ADMIN_PASSWORD` value:

   ```env
   ADMIN_PASSWORD="your-new-long-unique-password"
   ```

3. Restart the application:

   ```bash
   sudo systemctl restart shared-chronicle
   sudo systemctl status shared-chronicle
   ```

4. Verify the new password in a private/incognito browser window before closing your existing admin session.

### Local `.env` installation

1. Stop the application with `Ctrl+C`.
2. Edit `.env` and replace `ADMIN_PASSWORD`.
3. Run `npm start` again.
4. Test the new password in a private/incognito window.

Changing `ADMIN_PASSWORD` does not modify campaign data, player links, uploads, or D&D Beyond links.

### Immediately sign out existing sessions

Admin sessions last up to eight hours. If `AUTH_SECRET` remains unchanged, an already-issued admin session can remain valid until it expires even after the password changes. New logins immediately require the new password.

To invalidate every existing admin and player session immediately:

1. Generate a new random `AUTH_SECRET`.
2. Replace `AUTH_SECRET` in the environment file at the same time as the password.
3. Restart the application.

Rotating `AUTH_SECRET` signs out both admins and players. It does not delete or replace player invitation links; players can use the same link and select their character again.

If `AUTH_SECRET` was never configured, the application derives it from `ADMIN_PASSWORD`. In that less desirable configuration, changing the password also changes the signing secret and therefore invalidates all sessions automatically.

## Backups and restore

A complete backup includes the whole persistent runtime root:

```text
/var/lib/shared-chronicle/data/
|-- index.json
|-- campaigns/
|   `-- <campaign-id>/
|       |-- campaign.json
|       |-- uploads/
|       `-- backups/
|-- archived-campaigns/
`-- migration-backups/
```

The Admin Control Panel on the landing page controls scheduled cadence and rollover retention, creates manual snapshots, provides downloads, and restores individual campaigns through a typed confirmation. A restore and every other existing-campaign write first preserve the current campaign as a safety backup. JSON snapshots do not contain uploaded image bytes, so put the entire `/var/lib/shared-chronicle` directory in your server backup routine.

For a consistent manual backup:

```bash
sudo systemctl stop shared-chronicle
sudo tar -czf shared-chronicle-backup-$(date +%F).tar.gz -C /var/lib shared-chronicle
sudo systemctl start shared-chronicle
```

To restore the whole installation, stop the service, restore `/var/lib/shared-chronicle`, ensure it is owned by `shared-chronicle:shared-chronicle`, and start the service again. To restore one campaign, use **Admin controls → Recent backup files → Restore**. The app asks for the campaign name and creates a safety snapshot of the current campaign before applying the selected backup.

## Updating

Back up the runtime directory first, then:

```bash
cd /opt/shared-chronicle
sudo -u shared-chronicle git pull --ff-only
sudo -u shared-chronicle npm ci --omit=dev
sudo -u shared-chronicle npm test
sudo systemctl restart shared-chronicle
sudo systemctl status shared-chronicle
journalctl -u shared-chronicle -n 100 --no-pager
```

Runtime data lives outside the checkout in the recommended layout, so replacing or updating the application files does not overwrite campaigns or uploads.

The seed file shipped with a release is used only when neither the current index nor legacy runtime data exists. An upgrade never copies seed data over an existing campaign. Keep these boundaries intact:

- application versions and Git checkout: `/opt/shared-chronicle`;
- campaigns, JSON backups and uploads: `/var/lib/shared-chronicle`;
- server backup target: the whole `/var/lib/shared-chronicle` directory.

If you deploy from ZIP or tar releases instead of Git, unpack each release into a fresh application directory and keep the same external `DATA_DIR` and `UPLOAD_DIR`. Never unpack application releases into `/var/lib/shared-chronicle`.

## Troubleshooting

### The service does not start

Check `journalctl -u shared-chronicle -n 100 --no-pager`. In production, startup fails when `ADMIN_PASSWORD` is empty. Also verify that the service account can write to `DATA_DIR`; older installations may also need access to `UPLOAD_DIR` during migration.

### Login works locally but not through the public domain

- Confirm the public site uses HTTPS when `COOKIE_SECURE=true`.
- Confirm the reverse proxy forwards requests to `127.0.0.1:3000`.
- Do not access the production installation over its raw HTTP port when secure cookies are enabled.

### Other browsers do not receive live updates

Disable response buffering in Nginx and give streaming connections a long read timeout. Caddy's normal reverse proxy supports the event stream without extra application configuration.

### Images fail to upload

Images are limited to 5 MB. Confirm the proxy permits at least 6 MB per request and that the campaign folders below `DATA_DIR` are writable.

### D&D Beyond or campaign-book syncing fails

The server needs outbound HTTPS access to `www.dndbeyond.com`, `character-service.dndbeyond.com`, and `raw.githubusercontent.com`. D&D Beyond character sheets and monster pages must also be publicly readable by the server.

## Security checklist

- Use a unique admin password stored in a password manager.
- Keep `AUTH_SECRET` independent from the password and out of source control.
- Use HTTPS and `COOKIE_SECURE=true` for internet-facing installations.
- Expose only ports 80 and 443; keep the Node port bound to `127.0.0.1`.
- Install operating-system and Node.js security updates.
- Back up both data and uploads.
- Test restores periodically.
- Rotate `AUTH_SECRET` if session cookies or server secrets may have been exposed.
