# Tailscale HTTPS Manager for ZimaOS

A small, password-protected Docker web interface for managing `tailscale serve` HTTPS listeners on an existing Tailscale container.

## Important security note

Mounting `/var/run/docker.sock` gives this manager effectively root-level control over Docker on the host. Keep this dashboard private, use a long unique password, and do not expose port 7778 through a public reverse proxy. The UI uses a dedicated username/password login page with signed, HTTP-only, SameSite session cookies. Use it only on a trusted LAN or behind a trusted HTTPS access layer. The default in-memory session store is intended for this single-instance lightweight deployment. Routes created by this app are tailnet-only unless you explicitly make one public with Funnel.

## What it does

- Lets you choose which Tailscale container to manage from the web UI (gear button in the header), without editing `docker-compose.yml`.
- Lists current Tailscale Serve HTTPS listeners.
- Adds routes using `tailscale serve --bg --https=PORT http://127.0.0.1:HOST_PORT` (or `https+insecure://` for apps that serve HTTPS), or `tailscale funnel ...` for public routes.
- Shows which routes are public (Funnel) or tailnet-only, and lets you switch them.
- Enables/disables routes.
- Removes routes.
- Edits a route's name and ports.
- Adds routes to Docker apps or to any other plain HTTP service on a host port.
- Sorts routes by name (A–Z) or in your own order.
- Backs up and imports routes.
- Opens each application directly through its Tailscale HTTPS hostname and configured port.
- Uses matching dark, rounded application selectors for consistent form styling.
- Saves route names and target ports in `./data/routes.json`.

## Deploy on ZimaOS

1. Copy this folder to a persistent location, for example `/DATA/AppData/tailscale-https-manager`.
2. Edit `docker-compose.yml`.
3. Change `MANAGER_PASSWORD` to a long, unique password. Do not leave the example value.
4. Change `SESSION_SECRET` to a different random string of at least 32 characters. Keep it private and stable between restarts.
4. Confirm `TAILSCALE_CONTAINER` matches the actual Docker container name (the supplied setup uses `tailscale`).
5. Ensure the existing Tailscale container is running with host networking.
7. From this folder run:

   ```bash
   docker compose up -d --build
   ```

8. Open `http://ZIMAOS-IP:7778` and sign in with user `admin` and the password you configured.

### Docker Compose

The supplied `docker-compose.yml` looks like this. Change the values marked `CHANGE-THIS` before starting it:

```yaml
services:
  tailscale-https-manager:
    container_name: tailscale-https-manager
    image: tailscale-https-manager:latest
    build: .
    restart: unless-stopped
    ports:
      - "7778:8080"
    environment:
      MANAGER_USER: "admin"
      MANAGER_PASSWORD: "CHANGE-THIS-TO-A-LONG-RANDOM-PASSWORD"
      SESSION_SECRET: "CHANGE-THIS-TO-A-RANDOM-STRING-OF-AT-LEAST-32-CHARACTERS"
      # Default Tailscale container. Can be changed later from the UI (saved in ./data/settings.json).
      TAILSCALE_CONTAINER: "tailscale"
      CONFIG_DIR: "/data"
      PORT_MIN: "443"
      PORT_MAX: "10999"
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - ./data:/data
x-casaos:
  hostname: ""
  icon: https://raw.githubusercontent.com/billyj80/tailscale-https-manager/refs/heads/main/public/tailscale.svg
  id: tailscale.httpsmanager
  index: /
  main: tailscale-https-manager
  title:
    custom: tailscale-https-manager
name: tailscale-https-manager
```

| Setting | Purpose |
| --- | --- |
| `7778:8080` | Web UI port on the ZimaOS host (container port 8080). Keep it private. |
| `MANAGER_USER` / `MANAGER_PASSWORD` | Login for the dashboard. Use a long, unique password. |
| `SESSION_SECRET` | Signs session cookies. At least 32 random characters, kept stable between restarts. |
| `TAILSCALE_CONTAINER` | Default Tailscale container to manage. Can be changed from the Settings window. |
| `CONFIG_DIR` | Where saved routes and settings are stored inside the container (`/data`). |
| `PORT_MIN` / `PORT_MAX` | Allowed Tailscale HTTPS port range. |
| `ALLOW_HTTP` | Optional. Set to `true` to ignore the **Block HTTP** setting (lock-out recovery). Leave it unset normally. |
| `/var/run/docker.sock` | Gives the manager access to Docker. See the security note above. |
| `./data:/data` | Persists `routes.json` and `settings.json`. On ZimaOS/CasaOS use an absolute path such as `/DATA/AppData/tailscale-https-manager-data:/data` so the folder is not lost when the app is updated. Keep it outside the app's own folder (`/DATA/AppData/tailscale-https-manager`), because uninstalling the app from ZimaOS can delete that folder together with your routes and settings. |

## Host ports that are not Docker apps

In **Add application**, choose **Host port (not Docker)**, enter a name and the port (for example `80`, `81` or `82`), then pick an HTTPS port. The service must speak HTTP, or HTTPS with **App uses HTTPS** ticked, and answer on `127.0.0.1` on the server running Tailscale (with host networking).

## Apps that serve HTTPS

Some apps only offer HTTPS, usually with a self-signed certificate. Tick **App uses HTTPS (self-signed)** in **Add application** and the manager runs:

```bash
tailscale serve --bg --https=8443 https+insecure://127.0.0.1:3002
```

`https+insecure` skips certificate checking between Tailscale and the app, so use it only for services on this server.

## Using with a Gluetun VPN

The manager can be used with apps that run behind [Gluetun](https://github.com/qdm12/gluetun) (`network_mode: service:gluetun` or `container:gluetun`).

- Publish the app's port on the **gluetun** service, not on the app.
- In **Add application**, pick the `gluetun` container and that host port, or use **Host port (not Docker)**.
- Keep the Tailscale container on host networking. It does not go behind Gluetun.

Example with Chromium, which serves HTTPS on port 3001:

```yaml
services:
  gluetun:
    image: qmcgaw/gluetun
    # ...your VPN settings...
    ports:
      - "3002:3001"
  chromium:
    image: lscr.io/linuxserver/chromium:latest
    network_mode: service:gluetun
```

Add a route with host port `3002`, tick **App uses HTTPS (self-signed)**, and open the route's link. The app's own internet traffic goes through the VPN, while you reach it over your tailnet.

## Editing a route

Click **Edit** on a managed route to change its name, host port, Tailscale HTTPS port or the self-signed HTTPS setting.

- For an active route the new setup is started first. If the HTTPS port changed, the old one is then removed, and you need to update your bookmarks.
- A disabled route is saved and stays disabled.
- A public route can only move to a port Funnel supports. Make it private first otherwise.
- **Unmanaged** routes need **Manage** before they can be edited.

## Sorting routes

Use the buttons beside **HTTPS routes**. **Name A–Z** sorts by name and turns dragging off. **Custom** shows your dragged order. The choice is remembered in your browser and does not change the saved order.

## Hiding the Add application panel

Use the button on the right of **Add application** to hide it, together with the raw Tailscale Serve status panel below it, and widen the route list. The **+** button next to the Tailscale status brings it back. The choice is remembered in your browser.

## Route list and status layout

- When the **Add application** panel is hidden, each route shows its name and address on one line, with **Managed here** or **Unmanaged** below.
- **View raw Tailscale Serve status** is in its own panel under **Add application**. Each entry shows the address, the access type such as `(tailnet only)`, and the proxy target on separate lines.

## Backup and import

Both buttons are in **Settings** (gear button).

- **Back up routes** downloads a JSON file with the selected Tailscale container's routes (name, ports, on/off state and custom order), including live routes that point to this server.
- **Import routes** adds the missing routes from that file after you confirm. HTTPS ports already in use are skipped.
- Imported routes are never made public. Click **Expose** again for routes that used Funnel.
- Passwords, two-factor setup and settings are not included.

## Reordering routes

Grab a route and drag it: the whole row lifts off the list like a window and follows your pointer, the other routes slide out of its way, and a dashed slot shows where it will land. Release to drop it, or press Esc to cancel. With a mouse you can grab the row anywhere except its buttons and links; on touch screens use the grip handle. With the keyboard, focus the handle and press the Up or Down arrow key. The order is saved per Tailscale container in `./data/routes.json` (the `order` list). New routes appear at the bottom until you move them.

## ARM and Synology

The app is pure JavaScript with no native modules, and the base image `node:22-alpine` supports ARM, so it runs on ARM CPUs (Synology, Raspberry Pi and similar) as well as Intel/AMD.

- **Build on the NAS (works everywhere):** `docker compose up -d --build` builds an image for the NAS's own CPU, so nothing extra is needed.
- **Pull a ready-made image:** the GitHub Actions workflow in `.github/workflows/docker-publish.yml` publishes one multi-architecture image (`linux/amd64`, `linux/arm64`, `linux/arm/v7`) to `ghcr.io/billyj80/tailscale-https-manager` with the version tag and `latest`. Docker picks the right one for the CPU automatically. To use it, in `docker-compose.yml` set `image: ghcr.io/billyj80/tailscale-https-manager:latest` and remove the `build: .` line. If the package is private, make it public in the GitHub package settings or run `docker login ghcr.io` on the NAS.
- **Synology notes:** use Container Manager (or `docker compose` over SSH). The Docker socket path `/var/run/docker.sock` is the same on DSM. The Tailscale container must use host networking, as on ZimaOS, and the UI port `7778` must be free on the NAS. Check your CPU with `uname -m` (`aarch64` = arm64, `armv7l` = arm/v7).
- If the `arm/v7` part of the workflow ever fails to build, delete `,linux/arm/v7` from `platforms:` in the workflow.

## Blocking plain HTTP

Open **Settings → Block HTTP** and switch it on to allow HTTPS only. Requests that did not arrive over HTTPS are refused with a 403 page, including the login page and the API, so `http://ZIMAOS-IP:7778` stops working and you open the manager through its Tailscale HTTPS address instead (for example by adding a route to port 7778 with this manager).

- HTTPS is detected from the `X-Forwarded-Proto: https` header that Tailscale Serve or a reverse proxy adds (`X-Forwarded-Ssl: on` and `Forwarded: proto=https` are also accepted). The container itself still listens on plain HTTP.
- The switch can only be turned on from a page you opened over HTTPS. This stops you locking yourself out, and it also tells you if your proxy does not send the header.
- The setting is saved in `./data/settings.json` and survives restarts. `/api/health` stays reachable over HTTP for health checks.
- **If you are locked out** (for example the HTTPS route was removed): set `ALLOW_HTTP: "true"` on the container and restart it, switch the setting off, then remove `ALLOW_HTTP` again. Deleting the `httpsOnly` line from `./data/settings.json` also works.
- This is a browser-level guard. The header can be faked by someone who can reach port 7778 directly, so for strong isolation also avoid publishing 7778 to your LAN, for example `"127.0.0.1:7778:8080"` once your HTTPS route works.

## Choosing the Tailscale container

`TAILSCALE_CONTAINER` in `docker-compose.yml` sets the default. To use a different container (for example `tailscale-network`), click the gear button in the header and pick it from the list of Docker containers on this server.

- The manager checks that the container is running and responds to `tailscale status` before switching, and warns if it is not signed in or not using host networking.
- The choice is saved in `./data/settings.json` and survives restarts. Choose **Use default** in the same dialog to go back to `TAILSCALE_CONTAINER`.
- Each Tailscale container keeps its own saved route list: the default uses `routes.json`, others use `routes.<container>.json`.
- This only lists containers in the Docker instance this manager can reach through its socket, so it cannot manage Tailscale on a different server.

## Port behaviour

- Tailscale HTTPS ports are limited to `PORT_MIN`–`PORT_MAX`. The supplied Compose files set **443–10999**; without these variables the range is **8443–8999**. The web form and the server both enforce it.
- The HTTPS port field defaults to **8443**. If 8443 is already in use (by Tailscale Serve or a saved route, including disabled ones), the field defaults to the **next free port** in the allowed range instead. You can still type a different port within the range; if that one is taken, adding the route is rejected.
- Enter the Docker **host-published** port as the target. Example: Vaultwarden host port `10380` proxies to its container port `80`; WebDAV host port `5005` proxies to whichever internal container port its own Docker mapping specifies.
- Tailscale uses `127.0.0.1:HOST_PORT` as the backend because the Tailscale container uses host networking.

## Public access with Tailscale Funnel

Funnel makes a route reachable from the **public internet**, not just your tailnet.

- Tick **Make public with Tailscale Funnel** when adding a route, or use **Make public / Make private** on an active route. Public routes show a **Public** badge. Making a route public always asks for confirmation.
- Tailscale only allows Funnel on HTTPS ports **443, 8443 and 10000**. With the default range 8443–8999, **8443 is the only Funnel-capable port**, so at most one route can be public at a time. Widen `PORT_MIN` / `PORT_MAX` if you need 443 or 10000.
- Funnel must be allowed for the device in your Tailscale admin console (HTTPS enabled, plus the `funnel` node attribute in the access policy). If it is not, the manager shows Tailscale's message.
- Routes not created here (such as an existing Vaultwarden route) can also be made public or private from the dashboard.
- Removing or disabling a route turns Funnel off first.
- This manager can be given its own HTTPS port, but the server refuses to put it on Funnel. **Never expose this manager (port 7778) through Funnel.** Anything made public needs its own strong login.

## Existing Vaultwarden route

The supplied guide describes the current route as:

```bash
docker exec tailscale tailscale serve --bg --https=8443 http://127.0.0.1:10380
```

The manager does not run this command automatically. It detects the live listener and displays it as an **Unmanaged** route. It will not overwrite it, and **Manage** saves it.

## Troubleshooting

- If the dashboard reports that Tailscale is unavailable, check `docker ps` and confirm the container name.
- Check the Tailscale CLI manually with `docker exec tailscale tailscale serve status`.
- If a target app is unreachable, confirm its host port is published and reachable from the ZimaOS host at `127.0.0.1:PORT`.
- **A route you created by hand is missing:** run `docker exec tailscale tailscale serve status` (use your container's name). The manager only sees routes in that container, not in Tailscale installed directly on the server. Also check the selected container in **Settings**.
- The route list refreshes every 15 seconds.
- The per-route **Open** link is built from the Tailscale device DNS name reported by `tailscale status --json`; it opens `https://DEVICE-DNS-NAME:PORT` in a new tab. If Tailscale does not report a DNS name, the link is omitted.

## Limitations

- Routes are configured at the HTTPS root path `/`; path-based routing and TLS certificate management are not provided.
- The app does not install, update, or replace Tailscale.
- The manager relies on a Docker socket mount. For a hardened deployment, replace the broad Docker socket access with a narrowly scoped host-side helper.


### v1.0
- Updated the Unmanaged label to use the same rounded-rectangle shape, height, padding and alignment as the Remove button.
- Replaced native Docker application and host-port dropdowns with scrollable selection dialogs.
- Made the Unmanaged status a disabled, non-interactive button with no hover or focus highlighting.
- Moved the Docker host port selector above the Tailscale HTTPS port field.
- Made both port fields full width, matching the other form fields.
- Reduced the Unmanaged, Open and Remove buttons in unmanaged route rows by 15%.

### v2.0
- Added a **Tailscale container** selector in the UI so the managed Tailscale container can be changed without editing `docker-compose.yml`. The selected container is shown in the connection status.
- Saved routes are now kept per Tailscale container.
- Tailscale container selector is now an icon-only gear button; the selection dialog is wider so long container and image names fit.
- Added Tailscale Funnel support: public/private badge, per-route Make public / Make private, and a Funnel option when adding a route.
- HTTPS ports are now limited to 8443–8999 by default (`PORT_MIN` / `PORT_MAX`), enforced in the form and on the server.
- Tailscale commands now time out after 30 seconds instead of hanging.
- Removed automatic free-port finding; the HTTPS port field now defaults to 8443.
- The HTTPS port field now defaults to the next free port when 8443 is not available (checked against live Tailscale Serve listeners and saved routes). A port you type yourself is never overwritten.
- Replaced the browser's native pop-ups (alert / confirm) with dialogs styled to match the dashboard: Remove, Make public / Make private and error messages.
- Links in messages are now clickable. For example, if Funnel is not enabled on your tailnet, the link Tailscale gives you to enable it opens in a new tab.
- Add-route errors are also shown in the dialog, with clickable links.
- **Settings** moved to a gear button to the right of Log out. It opens a Settings window with three sections:
  1. **Tailscale container**: shows the container in use and lets you change it.
  2. **Funnel**: turn Funnel on or off for the whole manager, and **Check status** to see Tailscale state, HTTPS certificates, Funnel permission for this device, usable ports and which routes are public right now. Turning Funnel off also makes any public route private.
  3. **Two-factor authentication**: scan a QR code with an authenticator app (Google Authenticator, Microsoft Authenticator, Authy, 1Password and similar), confirm with a code, and save the 8 one-time recovery codes. Sign-in then asks for a code after the password. Turning it off needs your password and a current code.
- The Remove button is now a bin icon.
- Repeated failed sign-ins (password or code) are temporarily blocked: 8 failures within 15 minutes.
- New dependency: `qrcode` (installed automatically when the image is built).

### v3.0
- This manager now appears in the **Select Docker application** list, so you can give it its own HTTPS port. It is marked "This manager" and cannot be made public with Funnel (the server refuses it).
- Multi-architecture support: the image now builds for `linux/amd64`, `linux/arm64` and `linux/arm/v7`, so it runs on ARM Synology models. Added a GitHub Actions workflow that publishes the multi-arch image to ghcr.io, plus a `.dockerignore`.
- **Settings → Block HTTP**: a switch that refuses plain HTTP and allows HTTPS only. It can only be turned on from an HTTPS page, so you cannot lock yourself out by accident. `ALLOW_HTTP=true` is the recovery override.
- **Settings → Support**: a Buy me a coffee button at the bottom of the Settings window.
- Added a GitHub link next to Buy me a coffee in Settings.
- **Drag and drop reordering**: drag the grip handle on the left of a route (mouse or touch) to change the order of the HTTPS routes, or focus the handle and use the Up / Down arrow keys. The order is saved per Tailscale container and survives restarts. New routes appear at the bottom until you move them.
- Fixed `ENOENT: no such file or directory, open '/data/settings.json.tmp'`. The `data` folder is now re-created before every save, and a failed save shows a clear message naming the file and folder.
- Fixed **Block HTTP** switching itself off, and all routes showing as **Unmanaged**, when `settings.json` or `routes.json` went missing (for example the `./data` folder was deleted or not persisted). The manager now keeps the last known settings and routes in memory, so Block HTTP, two-factor authentication and saved routes stay in force, and it writes them back to disk. An orange warning banner explains the problem on the main screen.
- **Manage** button on Unmanaged routes: saves a route that is already live in Tailscale so it is managed here again (name, enable/disable, reorder). The name box is pre-filled with the matching Docker app when one is found. Use it to rebuild the list after `routes.json` was lost, for example after reinstalling.
- `zima-compose.yml` now maps `/DATA/AppData/tailscale-https-manager-data:/data` (absolute path) so the data folder sits outside the app's own folder and survives reinstalling the app on ZimaOS / CasaOS.
- **Window-style drag and drop**: dragging a route now detaches the whole row from the list, like moving a window on Windows. The row follows the pointer freely (with a shadow and a slight lift), the other routes slide smoothly out of the way as you pass them, and a dashed slot shows where it will land. On release the row glides into place.
- Grab a route **anywhere on the row** with the mouse (buttons and links still work as normal). On touch screens and with a pen, use the grip handle so scrolling is not affected.
- Press **Esc** while dragging to cancel and put everything back.
- The page scrolls automatically when you drag near the top or bottom edge of the window.
- The automatic 15-second refresh no longer redraws the list while a drag is in progress.
- Keyboard reordering (focus the handle, then Up / Down) is unchanged, and the saved order format is the same, so no data migration is needed.
- To pick up the new interface after updating, rebuild the image: `docker compose up -d --build`. The ZimaOS compose file pulls `ghcr.io/billyj80/tailscale-https-manager:latest`, so pull the new image after the GitHub Action has published it.

### v3.1
- Mobile version layout fixes

### v3.2
**Quicker sign-in**
- A new **Remember username** switch in Settings, under **Sign-in screen**, fills in your username so you only type your password. The cursor starts in the password box.
- It is off by default and applies only to the browser where you turn it on. The switch never saves your password.
- The sign-in box no longer starts with `admin` filled in. Turn the switch on if you want your username filled in.

**Show password**
- A new eye button shows or hides your password on the sign-in screen and in the **Disable 2FA** form.

**Settings**
- Removed the extra gap above Support.

### v3.3
**Fixes**
- The icon on the sign-in screen is no longer squashed.

### v4.0
- **Host port (not Docker)**: add HTTPS routes to services that are not Docker containers.
- **Sorting**: Name A–Z or Custom, on the right of the HTTPS routes heading.
- **Back up routes** and **Import routes**.
- The port field and its error messages now say **Host port**.
- To update, rebuild with `docker compose up -d --build`, or pull the new image once it is published.

### v4.3
- **Hide Add application**: a button on the panel hides it, and the **+** button next to the Tailscale status brings it back. The choice is remembered in your browser.
- Minimise animation in the style of Windows 11: the panel shrinks and fades into the **+** button, and grows back. It is skipped when reduced motion is set.
- **Back up routes** and **Import routes** moved into **Settings**.
- The raw Tailscale Serve status moved to its own panel, which hides with **Add application**, and now uses three lines per entry.
- The widened route list shows name and address on one line.

### v5.0
- **HTTPS backends**: a new **App uses HTTPS (self-signed)** option in **Add application** uses `https+insecure://`. The setting is kept when you disable, enable, expose, back up, import or **Manage** a route.
- **Edit** button on managed routes to change the name, host port, HTTPS port or backend type.
- Fixed a built-in **Vaultwarden** example entry hiding a real route on port 8443. Routes created by hand now show as **Unmanaged** with their actual target.
- README: added how to use the manager with apps behind a **Gluetun VPN**.

## Two-factor authentication notes

- The 2FA secret and hashed recovery codes are stored in `./data/settings.json` (file mode 600). Keep `./data` private.
- A code can only be used once. If you just signed in with a code and then need another one straight away, wait for the app to show the next code.
- **Locked out?** Use a recovery code at the code prompt. If you have none left, stop the container, delete the `"twoFactor"` entry from `./data/settings.json`, and start it again.
