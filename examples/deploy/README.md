# Deploying a listener

Files for running `conduit listen` as a service, in two forms. Both give the
listener a read-only root filesystem, volumes for state and project files, memory
and process limits, a health check and a stop timeout, and let it out only through
a proxy with a domain allowlist. Why each setting is there is in
[deployment hardening](../../docs/deployment-hardening.md).

| | [Docker Compose](#docker-compose) | [Quadlet](#quadlet-rootless-podman) |
|---|---|---|
| Runs as | your Docker daemon, Docker 28 or later | two locked service users, rootless Podman 4.9 or later with `pasta` |
| What stops a program that ignores the proxy | the listener's network has no route out | nftables rules by user id |
| Use it for | trying it out, or a host that already runs Docker | the deployment the hardening guide recommends |

They need an engine image that starts under `tini` and has `/project`: a release after
2.2.0, or one built from this tree.

| File | What it is |
|---|---|
| `flow/` | A small webhook flow and its `engine.yaml`, to try the deployment. Replace it with yours |
| `compose.yaml`, `.env.example` | The Compose deployment and its values |
| `compose.conduit-entry.yaml` | Adds cgroup containment and `run_as`, for flows with harness stations |
| `quadlet/` | The same deployment as Podman units, one directory per service user |
| `nftables/conduit-egress.nft` | The rules for the Quadlet users |
| `proxy/` | The egress proxy: Squid, its rules and `allowed-domains.txt` |
| `Dockerfile.claude` | The engine image with a pinned [Claude Code CLI](#the-claude-code-cli) |

All names, domains and secrets here are placeholders. Left unchanged, nothing starts:
Compose refuses an empty value in `.env`, the Quadlet image does not exist and its unit
checks for the secret, and the nftables file fails to load while its users do not exist.

## Docker Compose

```sh
cp .env.example .env          # fill in every empty value
$EDITOR proxy/allowed-domains.txt
docker compose up -d --build --wait
```

The webhook port is on `127.0.0.1:8080`. Set `WEBHOOK_PORT` in `.env` for another. Put a
reverse proxy that terminates TLS in front of it. To send the example flow a signed event:

```sh
. ./.env
body='{"hello":"world"}'
signature=$(printf %s "$body" | openssl dgst -sha256 -hmac "$EXAMPLE_WEBHOOK_SECRET" | sed 's/.*= *//')
curl -H 'content-type: application/json' -H 'x-delivery: first' \
  -H "X-Hub-Signature-256: sha256=$signature" -d "$body" http://127.0.0.1:8080/example
```

The answer has the run's id. `docker compose exec listener bun --no-env-file --config=/dev/null src/cli/main.ts run status
--run <id>` shows it, and the run keeps the event as `received.json` below `/project`.

- **Networks.** The listener is only on `inside`, which has no route out and no address
  of the host. The proxy is on both networks. Docker publishes no port of a container
  without a route, so the proxy also passes webhooks to the listener, and that port
  reaches nothing else.
- **Your flow.** Mount it at `/flows`, never at `/app`. Its `project_root` is
  `../project`, relative to `flow.yaml`.
- **Secrets** are environment variables, the only form the engine reads. Anyone who can use
  the Docker daemon can read them with `docker inspect`, and could start a container as root.
- **Harness stations.** Add `-f compose.yaml -f compose.conduit-entry.yaml` to each
  command. Harness CLIs also need the proxy: add `HTTPS_PROXY,HTTP_PROXY,NO_PROXY` to the
  adapter's `_ENV` list, because a harness gets only the variables named there.

## Quadlet (rootless Podman)

The listener and the proxy run as different users, so that nftables can tell them
apart. As root:

```sh
useradd --system --create-home --shell /usr/sbin/nologin conduit-svc
useradd --system --create-home --shell /usr/sbin/nologin conduit-proxy
# System users get no range by default. Use ranges that /etc/subuid and /etc/subgid do not have yet.
usermod --add-subuids 100000-165535 --add-subgids 100000-165535 conduit-svc
usermod --add-subuids 165536-231071 --add-subgids 165536-231071 conduit-proxy
loginctl enable-linger conduit-svc
loginctl enable-linger conduit-proxy

# The secrets: .env.example without CONDUIT_IMAGE, filled in.
install -d -m 0755 /etc/conduit
install -m 0640 -g conduit-svc listener.env /etc/conduit/listener.env
# The flow, owned by root and mounted read-only.
install -d /srv/conduit && cp -r flow /srv/conduit/flow

# Each user's units, where only root can change them.
install -D -m 0644 -t "/etc/containers/systemd/users/$(id -u conduit-svc)" quadlet/conduit/*
install -D -m 0644 -t "/etc/containers/systemd/users/$(id -u conduit-proxy)" quadlet/conduit-proxy/*
```

**The rules first.** Put both users' ranges in `nftables/conduit-egress.nft`, then load
it and make it load at boot, before the units start:

```sh
install -D -m 0644 nftables/conduit-egress.nft /etc/nftables.d/conduit-egress.nft
nft -f /etc/nftables.d/conduit-egress.nft
echo 'include "/etc/nftables.d/conduit-egress.nft"' >>/etc/nftables.conf
systemctl enable nftables
```

The listener's unit does not start while the rules are not loaded. It cannot notice rules
that are removed while it runs, so do not flush them.

**The images.** The rules also stop these users from pulling, so build or save each
image as another user and hand it over. Set `Image=` in `conduit-listener.container` to
yours, by digest.

```sh
podman build -t localhost/conduit-proxy:1 proxy
podman save localhost/conduit-proxy:1 | (cd / &&
  sudo -u conduit-proxy XDG_RUNTIME_DIR="/run/user/$(id -u conduit-proxy)" podman load)
```

Then start both, the proxy first:

```sh
for user in conduit-proxy conduit-svc; do systemctl --user -M "$user@" daemon-reload; done
systemctl --user -M conduit-proxy@ start conduit-proxy
systemctl --user -M conduit-svc@ start conduit-listener
```

**Verify the egress rules**, as the listener's user. The first command must fail, and the
second must answer 403 from the proxy:

```sh
cd / && sudo -u conduit-svc curl --noproxy '*' https://www.example.com
cd / && sudo -u conduit-svc curl -x http://127.0.0.1:3128 https://www.example.com
```

For flows with harness stations, uncomment the `conduit-entry` lines in
`conduit-listener.container`, and add the proxy variables to the adapter's `_ENV` list as
above.

## The egress proxy

`proxy/allowed-domains.txt` is the allowlist. The proxy opens a tunnel to port 443 of
those domains, refuses everything else with 403, private addresses included, and logs both (`docker compose logs
proxy`, `podman logs conduit-proxy`). Rebuild the image and restart after a change.

A model server on your own network, or one that speaks plain HTTP, does not go through this
proxy. Add its host to `NO_PROXY`, and give the listener a way to that one address: a shared
internal network in Compose, an `accept` rule in the `conduit` chain for Quadlet.

The proxy setting alone stops nothing: a program can ignore it. That is what the network
in Compose and the nftables rules are for. What stays open:

- The allowlist is for the whole container. Every station, tool and script in it can send
  data to every allowed domain. Denying egress per harness call is
  [#173](https://github.com/theaiteam-dev/conduit/issues/173).
- The proxy sees the domain a program asks for, not what is inside the tunnel. A domain
  behind a shared CDN can lead to other sites on it.

## The Claude Code CLI

`Dockerfile.claude` adds the CLI for `claude-headless` and `agent-sdk` stations, pinned by
version and checksum:

```sh
docker build -f Dockerfile.claude --build-arg CONDUIT_IMAGE=<pinned engine image> -t conduit-claude .
```

Conduit publishes no image with the CLI. It is not open source, so read its licence terms
before you share an image that contains it. Registering the adapter and its credentials is
in [harness adapter registration](../../docs/harness-adapter-registration.md).

## Tests

CI runs `scripts/test-deploy-compose.sh`, `scripts/test-deploy-egress.sh` and
`scripts/test-deploy-quadlet.sh`. The rules are tested in a container's network namespace,
and the Quadlet units are generated and their `podman run` commands run, but no unit is
started by systemd.
