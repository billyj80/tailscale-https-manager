# Tailscale HTTPS Manager for ZimaOS

A small, password-protected Docker web interface for managing `tailscale serve` HTTPS listeners on an existing Tailscale container.

## Important security note

Mounting `/var/run/docker.sock` gives this manager effectively root-level control over Docker on the host. Keep this dashboard private, use a long unique password, and do not expose port 7778 through a public reverse proxy. The UI uses a dedicated username/password login page with signed, HTTP-only, SameSite session cookies. Use it only on a trusted LAN or behind a trusted HTTPS access layer. The default in-memory session store is intended for this single-instance lightweight deployment. Tailscale Serve routes created by this app remain tailnet-only.

## What it does

- Lists current Tailscale Serve HTTPS listeners.
- Adds routes using `tailscale serve --bg --https=PORT http://127.0.0.1:HOST_PORT`.
- Enables/disables routes.
- Removes routes.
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

## Port behaviour

- The Add application form automatically fills the Tailscale HTTPS port with the first unused port, starting at 8443 and checking upward against both live Tailscale Serve listeners and routes saved by this manager. You can still edit the suggested port manually.

- The HTTPS port field accepts values from 1 to 65535. Tailscale Serve performs the final validation when a route is created; ports already configured in Tailscale Serve are rejected by the manager.

- Default HTTPS port allocation range: 1–65535, matching the port range accepted by the manager. Tailscale Serve must also accept the selected port and it must not already be in use.
- Port 443 is the standard Tailscale HTTPS port and produces a clean URL without `:443`. If another service (for example, Nginx Proxy Manager) already occupies the relevant listener, choose another available port.
- Enter the Docker **host-published** port as the target. Example: Vaultwarden host port `10380` proxies to its container port `80`; WebDAV host port `5005` proxies to whichever internal container port its own Docker mapping specifies.
- Tailscale uses `127.0.0.1:HOST_PORT` as the backend because the Tailscale container uses host networking.

## Existing Vaultwarden route

The supplied guide describes the current route as:

```bash
docker exec tailscale tailscale serve --bg --https=8443 http://127.0.0.1:10380
```

The manager does not run this command automatically. It detects the live listener and displays it as an existing route. It will not overwrite or remove it.

## Troubleshooting

- If the dashboard reports that Tailscale is unavailable, check `docker ps` and confirm the container name.
- Check the Tailscale CLI manually with `docker exec tailscale tailscale serve status`.
- If a target app is unreachable, confirm its host port is published and reachable from the ZimaOS host at `127.0.0.1:PORT`.
- The route list refreshes every 15 seconds.
- The per-route **Open** link is built from the Tailscale device DNS name reported by `tailscale status --json`; it opens `https://DEVICE-DNS-NAME:PORT` in a new tab. If Tailscale does not report a DNS name, the link is omitted.

## Limitations

- Routes are configured at the HTTPS root path `/`; path-based routing and TLS certificate management are not provided.
- The app does not install, update, or replace Tailscale.
- This first version uses Basic Authentication and a Docker socket mount. For a hardened deployment, replace the broad Docker socket access with a narrowly scoped host-side helper.


### v1.0
- Updated the Unmanaged label to use the same rounded-rectangle shape, height, padding and alignment as the Remove button.
- Replaced native Docker application and host-port dropdowns with scrollable selection dialogs.
- Made the Unmanaged status a disabled, non-interactive button with no hover or focus highlighting.
- Moved the Docker host port selector above the Tailscale HTTPS port field.
- Made both port fields full width, matching the other form fields.
- Reduced the Unmanaged, Open and Remove buttons in unmanaged route rows by 15%.
