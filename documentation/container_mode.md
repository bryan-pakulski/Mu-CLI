# Container mode

Container mode runs an ordinary MuCLI `Session` and agent loop inside a Docker
worker. The host process stays a supervisor and GUI bridge; it does not
translate tool calls. Inside the worker, `bash`, file operations, Git, Python
and package installs are normal process and filesystem operations.

For the isolation guarantees and their limits, see
[container_security.md](container_security.md).

## Session types

`session_type` and `agent_mode` are independent. The session type sets where
tools run and how approvals work:

| Session type | Execution | Tools | Approvals |
| --- | --- | --- | --- |
| `chat` | Host provider client | Research, memory, prompts, history, artifacts | No file/shell tools |
| `workspace` | Host | Attached-workspace behavior | Strict/YOLO controls |
| `container` | Docker worker | Full tool surface inside the worker | YOLO inside the sandbox |

A session saved without `session_type` loads as `workspace`.

Container sessions support every strategy mode (Feature, Research, Debug,
Security, Loop, Teacher). Selecting one changes the harness used inside the
worker on the next turn. Web and mobile proxy the mode APIs into the worker, so
plans, reports, proofs, curricula, sub-agent progress, context snapshots and
artifacts appear through the same Mode OS the host uses.

Create a session with the CLI:

```text
/session new --type chat notes
/session new --type workspace project
/session new --type container sandbox
```

Web and mobile creation forms keep the Dockerfile and network policy behind
expanding editors; both load the maintained Dockerfile template so you can
review or edit it before creation. The interactive TUI walks through container
setup after provider selection: it can attach the session to an existing
managed worker, or configure a new one stage by stage (name, Dockerfile,
mounts, allowlist, blocklist), printing build and attach progress as it goes.

## What the agent can touch

Inside a container session the Docker sandbox, not the attached-workspace list,
is the filesystem boundary. The agent may inspect and modify any non-secret
path in the worker, including `/`, system configuration, installed packages,
`/workspace` and every bind mount. Workspace containment, gitignore filtering,
approval prompts, plan-mode write blocking, lazy tool exposure and saved
tool-disable lists do not apply. Recursive search and semantic retrieval accept
an optional `path` root for locations outside the project mount.

This does not expose the host. A host path exists inside the worker only if
Docker mounts it. The Docker socket, host namespaces and privileged mode are
never exposed, and the secret-path denylist, credential-dump guard and output
redaction stay enforced. Secret-path overrides are ignored in container
sessions.

## Runtime layout

- MuCLI source is copied into the image at `/opt/mucli`.
- `/workspace` is a managed named volume.
- The host MuCLI home is mounted at `/root/.mucli` — the narrow persistence
  boundary for session JSON, memory, traces and artifacts.
- Other host paths appear only through explicit bind mounts.
- The Docker socket, host PID/IPC namespaces and privileged mode are never
  exposed.
- The worker listens only on its user-defined bridge network. Managed workers
  get unique internal ports starting at `30312`, not published on the host.
  Requests and callbacks require a per-container random bearer token.

## Network allowlist

Container mode does not touch the host firewall. Each worker is attached only to
a Docker `--internal` bridge, which has no external route. A small egress proxy
container is attached to both that internal bridge and a separate ordinary
bridge. Worker HTTP/HTTPS clients get proxy environment variables, so provider
traffic can leave only through the proxy.

The proxy applies these rules in order:

1. MuCLI control-plane endpoints (such as the supervisor callback) are allowed
   only on their exact configured host and port;
2. the user blocklist is evaluated and takes precedence;
3. the user allowlist is evaluated by hostname, wildcard hostname, explicit IP
   or CIDR;
4. every other CONNECT or HTTP destination is rejected.

The worker network has no external route, so connecting to a resolved provider
IP does not bypass the proxy. The proxy has no host mounts, runs read-only as
UID 65534, drops all capabilities and has `no-new-privileges`. Neither the
worker nor the proxy receives the Docker socket.

This needs only normal Docker daemon access. MuCLI never runs `sudo`,
`iptables`, `nftables` or any host firewall command during create, start, stop,
migration or removal.

## Artifacts

The agent publishes deliverables by name with inline content or a file path:

```json
{"name": "report.md", "content": "# Report"}
```

```json
{"name": "application.zip", "file_path": "/workspace/application.zip"}
```

Artifacts are copied into
`~/.mucli/sessions/<session>/artifacts/<artifact-id>/<name>`. The registry is
atomic and independent of `session.json`. Web and mobile clients list, download
and delete artifacts through session-scoped endpoints, and the web chat always
shows an expandable **Artifacts** section with an empty state before the first
deliverable.

## Seeing what it builds

The worker image ships headless Chromium. `browser_snapshot` screenshots a page,
and the model sees the image on its next turn. Inside the container
`http://localhost:<port>` is allowed — it is the container itself (the dev
server the agent started), never the host. Private, link-local and metadata
addresses stay blocked; external pages go through the egress proxy. Options: a
desktop/tablet/mobile viewport or explicit size, light/dark mode, waiting for a
selector, capturing one element, and up to 20 steps (click, fill, press, hover,
select, wait) on local pages. On the host (workspace sessions) loopback stays
blocked.

## Dynamic mounts

Docker cannot add a bind mount to a running container, so MuCLI:

1. commits the current writable layer to a derived image, preserving packages
   installed during the session;
2. stops and removes the old container;
3. recreates it with the same session/workspace volumes, network, token and all
   old mounts plus the new one;
4. starts the worker, which reloads session state from disk.

Mount changes are refused while a turn is active.

## Worker upgrades and diagnostics

Container registry records carry a worker protocol version. Loading an older
container session rebuilds the worker image from current MuCLI source,
preserving its named home/workspace volumes and explicit bind mounts.
Template-backed workers keep the template filesystem but get a fresh MuCLI
worker layer.

Host-to-worker requests bypass the parent process's HTTP proxy environment
variables; provider traffic inside the worker still uses the configured egress
proxy. A failed worker request reports the response detail and a redacted Docker
log tail in the GUI or TUI, not just an opaque HTTP status.

## Operational requirements

- Docker Engine and CLI available to the current user.
- Reachability from the host process to Docker bridge addresses.
- The GUI server bound to an address reachable through `host.docker.internal`
  (the builder adds the Linux host-gateway mapping).

Use `CommandRunner(dry_run=True)` in tests and planning tools to inspect every
Docker command without running it.

## Host-level container manager

Container environments can exist without a session. The browser GUI exposes the
local-only manager at `/containers`, linked from the session picker and the
active-session header. It can:

- create a standalone environment from the maintained Dockerfile or a template;
- start, stop, restart, inspect and remove managed containers;
- attach or detach a MuCLI session;
- open an interactive shell for manual package installation and setup;
- snapshot a configured environment as a reusable template.

Container management and browser shell endpoints reject non-loopback clients.
For remote hosts use the TUI commands instead of exposing shell access through a
LAN-bound GUI.

TUI examples:

```text
/container list
/container create research-box
/container create data-box --template python-data
/container shell research-box
/container attach research-box my-session
/container detach research-box my-session
/container snapshot research-box python-data "Python data tools"
/container stop research-box
/container remove research-box

/template list
/template snapshot research-box python-data
/template use python-data another-box
/template delete python-data
```

`/container shell` uses `docker exec -it`, so it has a normal TTY. Run it from a
chat, workspace or container session.

## Templates

A template is a named Docker image snapshot in
`~/.mucli/container_templates/registry.json`. New standalone environments and
container sessions can use that image as their base without rebuilding the
worker Dockerfile.

Snapshots clear provider API keys, worker tokens, supervisor URLs and runtime
network values before registering the image. `docker commit` excludes mounted
volumes, so session data, `/root/.mucli` and `/workspace` volume contents are
excluded; packages and files in the writable image layer are included.
