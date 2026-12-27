# Session sandbox

Chat and workspace sessions run their file tools and shell inside a sandbox. The sandbox sees only the session's own folders. Everything else on the computer is hidden unless you opt in or approve a temporary grant.

## What each session can reach

| Session | Files | Shell | Network |
|---|---|---|---|
| Chat | Its scratch folder | Sandboxed, scratch folder writable | Internet only |
| Workspace | Attached folders | Sandboxed, attached folders writable | Internet only |
| Container | The whole container | Runs in the container | The container's |
| Orchestration | Attached folders | Runs on the host | Host network |

Container sessions and job stages are not wrapped again: the container is the boundary.

## Chat scratch folder

- Each chat session gets `~/.mucli/sessions/<name>/scratch`. It's created on first use and deleted with the session.
- Chat gets `read_file`, `get_chunk`, `write_file`, `search_and_replace_file`, `list_dir`, `search_for_string`, `bash` and `bash_background` (with status, logs, kill and list).
- The folder holds up to 50 GiB. There's no file-count or per-file limit.

## File tools

- A path must sit beneath one of the session's roots: attached folders, the chat scratch folder, or an active folder grant.
- Files are opened with `openat2(RESOLVE_BENEATH)`. The kernel refuses `..`, absolute paths and symlinks that leave the root, even if a link is swapped in after the check.
- Folders named `.ssh`, `.gnupg` or `.aws` are refused anywhere inside a root. The secret-path denylist and `.gitignore` rules still apply.
- `read_document` and the browser snapshot tool read local files the same way. The browser never opens a `file://` URL itself.

## Shell

Every command runs in bubblewrap (`bwrap`):

- **Writable:** the attached folders (or the scratch folder).
- **Read-only:** `/usr`, `/opt`, a few files in `/etc`, your toolchains from `PATH` (`~/.pyenv`, `~/.cargo` with `~/.rustup`, `~/.local/bin`), and `~/.gitconfig`.
- **Home:** a private folder per session, `~/.mucli/sessions/<name>/sandbox-home`.
- **Environment:** only `PATH`, `LANG`, `LC_ALL` and `TZ`, plus opted-in variables. API keys never get in.
- **Hidden:** the rest of your home and the host. Secret files inside writable folders are masked.
- **Locked down:** new namespaces for everything, a seccomp filter (no `ptrace`, `mount`, `bpf`, new user namespaces and similar), and a process group killed on timeout.
- **codex** (`best_of_codex`, self-review) runs in the same sandbox with the repo read-only.

## Network

Commands get internet access through `pasta` when the network health check passes. Otherwise they get no network.

Before the command starts, these destinations are made unreachable:

- host loopback, including Mu's own port;
- private ranges (`10/8`, `172.16/12`, `192.168/16`), `100.64/10` and `169.254/16`, which covers cloud metadata;
- every subnet the host is on, such as your LAN and the Docker bridge.

DNS goes through a single forwarded address. The sandbox is IPv4 only. If the network can't be locked down, the command fails instead of running open.

## Virtual display

`display_start` runs a graphical app or game on a private screen inside the sandbox. The agent controls it with `display_input` and watches it with `display_snapshot` and `display_record`. Your desktop, mouse and keyboard aren't involved.

- Starting an app needs approval, like a shell command. That approval covers the input sent to it.
- It needs `Xvfb` and `ffmpeg` on the computer (`sudo apt install xvfb ffmpeg`).
- Graphics use software rendering, so heavy 3D games run slowly. There's no sound.
- There's one display per session. It closes with the session. It's refused when the session is unconfined.
- There's no window manager, so the display does its focus job: the newest window gets keyboard focus, and a click focuses the window under the pointer. Apps that ignore keys while unfocused (many games) still get input. Each result names the focused window.

## Standing opt-ins

Use these for things a workspace always needs, such as your orchestration config.

- Set them in **Settings → Sandbox → Workspace opt-ins**: a workspace folder, environment variable names, and read-only folders.
- They apply only to that workspace's shell. Variable values are read from your computer when each command runs.
- Refused: provider API keys, secret locations, credential folders, `/`, your home folder, and Mu's state folder.
- They're stored in Mu's state folder (`sandbox/workspace_optins.json`), which tools can't reach. No tool can change them.

## Access grants

For anything else, the agent asks and you decide.

1. The agent calls `request_access` with a kind, a target, a mode, a duration and a reason.
   - `path`: a folder, read-only or read-write.
   - `ssh`: the SSH agent socket, plus `config` and `known_hosts` read-only. Private keys are never shared.
     Mu finds the agent through `SSH_AUTH_SOCK` or the standard per-user sockets (`$XDG_RUNTIME_DIR/ssh-agent.socket`, `gcr/ssh`). A socket counts only if you own it and it answers as an agent. Mu never starts an agent or loads keys.
   - `port`: one host port on `127.0.0.1`.
   - `host`: one `host:port` on your local network, such as a LAN git server. Only that destination opens; the rest of the LAN and your computer stay blocked.
   - `docker`: the Docker engine socket, with `DOCKER_HOST` set. This is root-equivalent on your computer, so it is never on by default. Turn the Docker switch off in Access to refuse these requests and drop active grants.
   - `window`: one window you pick, to look at and record. See [Window sharing](#window-sharing).
2. The request waits for you on the web (session header), on Android (Settings → Sandbox access), or in the terminal (`/grants`).
3. You approve, set how long it lasts, narrow it (read-only, a subfolder) or deny it. You can never widen its folder or mode.
4. The grant applies from the agent's next command.

Rules:

- Only you can decide. This holds in YOLO mode too; the tool and the AI can't approve.
- Grants last 15 minutes by default and 8 hours at most. They're kept in memory only, so a restart ends them all.
- Expiry or revoke takes effect on the next command. Background commands that used the grant are killed.
- Every request, decision and end is written to `grants_audit.jsonl` in Mu's state folder.

### Window sharing

Off by default. Turn on **Window sharing** in the session's Access panel (or `/access window on`).

1. The agent asks for a window by description, such as "the Godot game window". It never sees a list of your windows.
2. In Mu on a desktop browser, choose the window in the browser's picker, check the preview, then confirm. Until you confirm, the agent gets nothing.
3. The agent can use `window_snapshot` for stills and `window_record` for video without sound. `keep_last_seconds` saves only the end of a recording. Images and clips show in the chat. So do browser snapshots, and PNG, JPEG, MP4 or WebM files published with `upload_artifact`.

- Sharing ends when the grant expires, you revoke it, you stop it, or the Mu tab closes or reloads.
- Pictures go to the model provider and can't be scrubbed for secrets.
- Mu refuses a whole screen when the browser reports one. Firefox doesn't, so check the preview.
- The agent can't click or type in a shared window.
- The browser needs `localhost` or HTTPS. Android and the terminal can't pick a window.

### Mu's own port

A grant for Mu's GUI port never connects to Mu directly. It goes to a read-only listener that:

- allows `GET` and `HEAD` only, and refuses websockets;
- refuses devices, pairing, CSRF, providers, security, orchestration, sandbox, job publishing and job settings;
- strips cookies and `Authorization`, and tags each request with its grant;
- closes when the grant ends.

The GUI checks the tag again and refuses any request whose grant isn't active, or that breaks the same rules.

## Health checks

`mu/sandbox/health.py` checks bwrap, user namespaces, seccomp, `openat2`, a real sandbox run with an escape attempt, `pasta`, the network lockdown, toolchains, the SSH agent, and session storage.

Results lead with a plain summary, for example "Shell, network and SSH are off. Fix below, then check again." Each root cause is listed once, with what it turns off, its fix and a command to copy. A check that only fails because an earlier one did shows as "waiting on …" instead of as another error. The raw checks sit under Details.

The results turn capabilities on or off:

| Capability | Needs |
|---|---|
| File tools | `openat2`, storage |
| Shell | file tools, bwrap, user namespaces, seccomp, the smoke run |
| Network | shell, `pasta` |
| SSH | shell, an SSH agent socket |

Where you see them:

- **Web:** Settings → Sandbox, with **Check again** at the top, and in each session's Access panel.
- **Android:** Settings → Sandbox, and each session's Access screen.
- **Terminal:** `/sandbox health`, `/sandbox health run` and `/access check`, plus a notice at startup.

The SSH agent is found through `SSH_AUTH_SOCK` or the standard per-user sockets, so Mu doesn't depend on how it was launched.

## Per-session access

Each chat and workspace session has its own Access view:

- **Web:** the lock button in the session header (it reads Sandboxed, Unconfined or what's off). The short "off" line opens the same panel.
- **Android:** the chat menu → Access.
- **Terminal:** `/access`.

It shows what the session reaches (folders, toolchains, opt-ins, network, SSH), its pending and active grants, the health summary, and its settings. Only you can change the settings; tools can't:

| Setting | Effect |
|---|---|
| Network | Turns internet off for this session's shell |
| Read-only folders, environment variables | Added for this session only, checked like opt-ins |
| Default grant length | Used when the agent doesn't ask for one |
| Unconfined (workspace only) | The shell runs without the sandbox. For working on Mu itself. File tools keep their folder limits |

Settings are kept in Mu's state folder, which sandboxes and tools can't reach. Terminal: `/access network on|off`, `/access unconfined on|off`, `/access grant-minutes N`.

## Fails closed

| Missing | Effect |
|---|---|
| `openat2` | No file tools in chat; file tools refuse every path |
| bwrap, user namespaces or seccomp | No shell in chat; workspace `bash` refuses to run |
| `pasta` | Commands get no network; port grants do nothing |
| SSH agent | SSH grants are refused. The check says why (no socket, stale `SSH_AUTH_SOCK`, not an agent, no keys) and how to fix it: `systemctl --user enable --now ssh-agent.socket`, then `ssh-add` |
| Docker engine | Docker grants are refused. The check says why (no socket, not in the `docker` group, engine not answering) |
| `Xvfb`, `ffmpeg` or X11 libraries | No virtual screen; everything else works. The check names what is missing and the install command, then starts a real screen in the sandbox to prove it works |
| Network lockdown fails | The command fails |

The sandbox never falls back to a plain host shell.

## Known gaps

- Sandboxed commands use IPv4 only.
- Docker access from a sandbox isn't supported.
- A sandbox can't start another sandbox. Running Mu's own sandbox tests needs an unconfined session.
