# Deployment Hardening

How to run a Conduit engine so that a hostile input compromises as little as possible.
[`installation.md`](installation.md) is the *how to run it*; this is the *how to run it
safely*. It complements [`harness-containment.md`](harness-containment.md): that document
covers what the kernel can and cannot contain *inside* a station's tool loop; this one
covers the outer wall — the container, the user, and the host — which
[ADR-0003](../adr/0003-packaging-and-distribution.md) names as the real containment
boundary.

None of this requires special hardware or a dedicated box. Every rule below is achievable
on one shared machine; that is the point.

---

## Start from the honest threat model

A flow's ingress **is** untrusted input reaching code you run. A photo posted to a channel
travels through image parsers (PIL, HEIF decoders, OpenCV, ML runtimes) with a deep CVE
history — treat "a file arrived" as "arbitrary code may execute, as whatever user the
engine runs as." Message text is injection surface into anything that interpolates it —
prompts, YAML, shell, API calls. A private workspace shrinks the attacker set to "a member,
a guest, or a compromised member"; it does not shrink it to zero.

So the question that shapes everything below is not *"will the parser be exploited?"* but
*"when it is, what does the process it runs in reach?"* The answer should be: **an empty
account, an immutable filesystem, and an allowlisted network.**

---

## The rules

[`examples/deploy/`](../examples/deploy/README.md) puts rules 1 to 6 and 9 into files: Quadlet
units for rootless Podman, a Compose file, an egress proxy with its nftables rules, and the
commands that create the service users. Start from those. The rules below say why each
setting is there.

### 1. Run as a dedicated, locked service user — never your own account

Create a system account used for nothing else: `nologin` shell, locked password, its own
primary group and **no supplementary groups** (no `sudo`, no `docker`, no `adm`), home
`0700`. The account's defining property is that it is **empty**: no SSH keys, no API
tokens, no dotfiles, no credentials for anything. An RCE that lands in it finds nothing to
steal and nowhere to pivot.

Then *prove* the isolation, don't assume it — from the service account, attempt to read
the things that matter (your real home directory, key files, token files) and confirm
`Permission denied` on every one. Re-verify after system changes; group membership drifts.

The single most common deployment mistake is running the engine as your interactive user
"for now." Every credential in your home directory is then one image-parser CVE away from
an attacker. If the container work has to wait, even a bare `sudo -u <svcuser>` process is
the bulk of the win — the user switch is the security boundary; the container is the
better home for it.

### 2. Prefer rootless Podman over root Docker

The engine image already drops to a non-root user *inside* the container, but the runtime
around it matters just as much:

- **The `docker` group is root-equivalent.** Any account in it can
  `docker run -v /:/host …` and own the machine. Running the engine via a docker daemon
  means the account that manages it holds root in all but name.
- **Rootless Podman has no daemon and no privileged group.** Run it *as the service
  user* (subuid/subgid range + lingering so the unit survives logout/boot). The user
  namespace means even a container escape lands as the unprivileged service user, not
  root.
- **The mount namespace turns "unreadable" into "absent."** File permissions protect
  secrets that are on the filesystem; a container only *has* the paths you mount. Your
  home directory isn't merely `Permission denied` — it does not exist in the flow's world.

If the flow uses `run_as` or needs cgroup containment, start the container with the image's
[`conduit-entry`](harness-containment.md#starting-a-container-with-conduit-entry). It starts
as root inside the container and leaves no root process behind.

Quadlet `.container` units under the service user's systemd manager give you one
supervised process with restart policy — and structurally prevent the classic operational
failure of a second, forgotten listener started by hand.

### 3. The flow's code is read-only to the flow

Whatever executes must not be writable by the thing executing it. Two compliant shapes:

- **Mounted checkout** (engine image + external flow directory): mount it **`:ro`**, owned
  by root or the deploy user on the host, never by the service user.
- **Baked-in** (`conduit build` per-flow images), run with a **read-only root
  filesystem**. A baked-in flow is not read-only by default: the generated Dockerfile
  copies it with `COPY --chown=conduit:conduit`, so the runtime user owns `/flow` and can
  rewrite it in the container's writable layer. Keep a tmpfs at `/tmp`, which Podman adds to
  a read-only container by default and Docker does not. Without a writable `/tmp`,
  `claude-headless` config isolation fails with `EROFS` when it creates its per-invocation
  config directory, and any station command that uses `mktemp` fails.

Either way, a compromised run cannot rewrite its own `flow.yaml`, prompts, or scripts to
persist across the per-event fresh process. The **writable paths are the state volume**
(`/data`) and the workspace volumes the constraints below require, nothing else.

Three constraints in the current engine affect this rule:

- With `defaults.workspace: per_run`, each run's workspace is created at
  `<project_root>/.conduit/runs/<run-id>/`, inside the flow directory. A read-only flow
  directory, mounted or baked in, therefore needs a writable volume mounted over
  `.conduit/runs` for each served flow, plus one for any other path the flow writes.
  Station `command`/`args` resolve relative to that workspace, so a flow whose
  commands name files relative to the flow directory cannot simply move its runs elsewhere
  ([#56](https://github.com/theaiteam-dev/conduit/issues/56),
  [#54](https://github.com/theaiteam-dev/conduit/issues/54)). A flow
  that names its scripts by absolute path can: the example flow is mounted read-only at
  `/flows` and sets `project_root: ../project`, a volume at `/project`, which the engine
  image has for this.
- Under Docker, the `.conduit/runs` volume must be writable by the `conduit` user. If the
  directory does not exist in the image, Docker creates the mount point owned by root and
  every run fails with `EACCES: permission denied, mkdir '/flow/.conduit/runs/<run-id>'`.
  For a baked-in flow, create `.conduit/runs/` in the flow directory before `conduit build`
  (a `.keep` file in it is enough): the `COPY --chown` then makes it `conduit`-owned, and
  Docker copies that ownership into a new named volume. For a bind mount, the host
  directory must be owned by the container's `conduit` UID. Rootless Podman gives a new
  named volume the container user's ownership, so it needs neither step.
- Nothing removes run folders unless the flow has a
  [`retention`](../SPEC.md#removing-old-run-folders-retention) block, so the
  `.conduit/runs` volume grows with every run. They hold whatever the workers read and
  wrote, private code and data included. Set `completed_days` and `failed_days` to the time
  you need them, and `max_size_gb` below the size of the volume. Check the block with
  `conduit runs prune <flow.yaml> --dry-run` before the listener serves it. Keep the
  `confirm` script on the read-only mount with the flow, never in the run folder, where a
  worker could write it. The script must not write in the run folder either. The folders are
  deleted, not overwritten.
- Do not mount a flow checkout at `/app`. The engine image keeps the kernel source there,
  and a mount over it fails at startup with `Module not found "src/cli/main.ts"`. Use a
  path such as `/flows` ([#55](https://github.com/theaiteam-dev/conduit/issues/55)).

### 4. Pin images by immutable reference

Deploy `<image>:git-<sha>` (or a digest), never `:latest`, and never enable auto-update on
a floating tag. A version bump is a deliberate, reviewable act: change the pin in the
config that is your source of truth, redeploy, and "which engine vintage is running" stops
being a forensic question. This is an operational rule with a security payoff — an
unreproducible deployment is one you cannot reason about after an incident.

`conduit build` always writes `FROM conduit-engine:latest` into the per-flow Dockerfile, so
the engine version inside a per-flow image depends on what that local tag pointed to at
build time. Pin the per-flow image you deploy, and record which engine release it was built
from, since the build cannot be reproduced from the Dockerfile alone.

### 5. Publish no ports you don't serve

Socket-Mode ingress is outbound-only: the listener needs **zero** inbound ports, so a
Socket-Mode deployment should publish none (`PublishPort=`/`-p` absent entirely). If you
do run webhook ingress, publish exactly that one port and terminate it behind a reverse
proxy you already trust — nothing else.

`conduit listen` starts its HTTP ingress server only when a served binding needs one (a
webhook route or a Slack Events API binding), so a listener with only Socket Mode and
[schedule](ingress-listener.md#scheduled-flows-type-schedule) bindings opens no port
([#44](https://github.com/theaiteam-dev/conduit/issues/44)). When it does start, it binds
`127.0.0.1` unless `--bind` names another address. On a bare-metal install behind a local
reverse proxy, keep the default. In a container, pass `--bind 0.0.0.0`, because a published
port does not reach the container's loopback, and restrict exposure on the host side of
the mapping instead (`-p 127.0.0.1:8080:8080` for a proxy on the same host). See
[`ingress-listener.md`](ingress-listener.md#http-server-when-it-starts-and-where-it-binds---port---bind).

### 6. Secrets are a runtime seam, not a file in the repo

The unit reads its environment from **one** injected source (an `EnvironmentFile=` or an
agent-templated equivalent) with allowlisted variable names — the same allowlist
discipline [`harness-containment.md`](harness-containment.md) applies to harness children.
Consequences:

- No secret in any git repo, image layer, or flow directory (`.dockerignore` already
  excludes `.env` from the engine image — keep it that way in per-flow images too).
- The env file lives outside the flow mount, owned root:servicegroup, mode `0640` or
  tighter.
- The *backend* that maintains the file (hand-placed, vault agent, secrets manager) is
  swappable behind the seam without touching the unit.

### 7. One credential domain per flow

Scope each flow's identity to exactly what it touches — and keep **effectful credentials
out of the ingress-facing container entirely**. The flow that receives untrusted input
should hold only what it needs to read and respond; the flow that writes to an external
system (publishes, charges, ships) runs as a **separate unit with a separate env file and
separate identity**, ideally provably unable to read the other's secrets. The two hand off
through the shared state volume — a selection file, a journal row — **never through a
shared secret.** Build this split *before* the first effectful integration goes live, not
after.

### 8. Bound untrusted input before the parsers

Cheap guards, in order, before bytes reach a decoder: mimetype allowlist → byte-size cap →
decoded-dimension ceiling (decompression bombs are a parser attack, not a bandwidth
problem). And when untrusted strings are written back into anything parseable — YAML,
JSON, shell, prompts — use a safe serializer (`yaml.safe_dump`, `json.dumps`), never
f-string interpolation, and length-cap free-text fields at ingress.

### 9. Default-deny egress

The mount namespace hides the filesystem; it does nothing to stop a popped container from
reaching the rest of your network. Add a host firewall rule (nftables or equivalent) that
default-denies egress from the container network and allowlists only what the flow
actually calls: the chat platform, the model endpoint, and — for the effectful container
only — its target API. An allowlist of domains needs a proxy, and a proxy needs the rule,
because a program can ignore the proxy setting.
[`examples/deploy/`](../examples/deploy/README.md#the-egress-proxy) has both. Lateral movement from a compromised flow should be a firewall drop,
not a discovery.

### 10. Name the residual risk

No single-host deployment closes everything: a *root* compromise of the host still reaches
whatever the host can reach, and no container defends against it. Write down, in your
deployment's own docs, exactly what remains open and why it's accepted — a named residual
risk gets re-examined when circumstances change; a pretended-closed one gets rediscovered
during an incident.

### 11. Back up the state, and try the restore

The state volume holds what the engine knows: which runs are waiting for a person, which
effects have happened, and every agent session. Run [`conduit backup`](./backup.md) on a
timer, as the engine's user, into a folder on another disk, and copy that folder off the
host with your own tools. The backup holds transcripts and journals, so protect it like the
volume itself; Conduit does not encrypt it. Mount only that one folder into the container,
and copy it away from outside: a compromised engine can overwrite what it can write.

```sh
podman exec --user conduit <ctr> bun --no-env-file --config=/dev/null src/cli/main.ts backup /backup/conduit
podman exec --user conduit <ctr> bun --no-env-file --config=/dev/null src/cli/main.ts backup verify /backup/conduit
```

Alert on every exit code but 0. Code 3 means that some agent sessions are not in the backup.
With `run_as`, start the backup through `conduit-entry` instead, as [Back up and
restore](./backup.md#exit-codes) shows. Run folders are not included.

Follow the [restore procedure](./backup.md#restore) once on a spare volume before you need
it. Its step 5 finds effects that ran after the backup, which a resumed run would repeat.

---

## Checklist

| # | Rule | Verify with |
|---|------|-------------|
| 1 | Locked, empty service user; no extra groups | `id <svcuser>`; `sudo -u <svcuser> cat <your-secrets>` → denied |
| 2 | Rootless Podman, Quadlet-managed, lingering on | `podman info --format '{{.Host.Security.Rootless}}'`; `loginctl show-user <svcuser>` |
| 3 | Flow code mounted `:ro`, or baked in and run with a read-only root filesystem; writable only `/data` and the run-workspace volumes | inspect mounts and `ReadOnly`; write-probe `flow.yaml` from inside the container → read-only |
| 4 | Image pinned by SHA/digest; no auto-update | unit file `Image=` line |
| 5 | No published ports (Socket Mode) | `podman port <ctr>` → empty; scan from another host |
| 6 | Secrets via one injected seam; none in repo/image | `podman image inspect` layers; git history |
| 7 | Effectful credentials in a separate unit/identity | ingress container env lacks them |
| 8 | Size/dimension caps + safe serializers at ingress | test with an oversized/hostile input |
| 9 | Default-deny container egress with allowlist | probe an unrelated host from inside the container |
| 10 | Residual risk written down | it's in your deployment docs |
| 11 | Backups off the host, and a restore that was tried | `conduit backup verify` exits 0 on the copy |
