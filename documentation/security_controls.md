# Secret-material controls

Three always-on layers keep the harness from reading, running against, or leaking common secret
material: SSH keys, cloud credentials, shell history, `.env*` files, PEM blocks, and API tokens.

They run independently of [plan mode](commands.md) and the write-approval flow, and apply even
when no workspace is attached. This is distinct from [security mode](security_mode.md), which
hunts for vulnerabilities *in your workspace*; the controls here protect the harness itself.

For the full defense catalogue see [security.md](security.md).

## Layer 1: path denylist

Wire-in: `mu/tools/_bounds.py:check_bounds`, which calls `is_denied_path()`
(`mu/security/secret_paths.py`) *before* the workspace check. Every file-touching tool
(`read_file`, `write_file`, `apply_diff`, `search_and_replace_file`, `get_chunk`, `bash`) routes
through it. Denied paths are refused regardless of workspace state.

| Category | Examples |
| --- | --- |
| SSH / GPG | `~/.ssh/**`, `~/.gnupg/**`, `id_rsa*`, `id_ed25519*`, `id_ecdsa*`, `authorized_keys`, `known_hosts` |
| Cloud credentials | `~/.aws/**`, `~/.azure/**`, `~/.config/gcloud/**`, `~/.kube/**`, `~/.docker/config.json`, `~/.config/gh/**` |
| Crypto material | `*.pem`, `*.key`, `*.pfx`, `*.p12`, `*.jks`, `*.keystore` |
| Shell config / history | `~/.bashrc`, `~/.zshrc`, `~/.profile`, `~/.bash_history`, `~/.zsh_history`, `~/.netrc`, `~/.npmrc`, `~/.pypirc` |
| App credentials | `credentials*.json`, `service-account*.json`, `~/.cargo/credentials*` |
| Dotenv | `.env`, `.env.*` |
| System | `/etc/shadow`, `/etc/sudoers`, `/etc/ssh/**`, `/proc/*/environ`, `/proc/*/cmdline` |

Symlinks are resolved with `os.path.realpath`; both the original and resolved basenames are
checked, so a symlink named `id_rsa` pointing anywhere is still denied.

There is no override at the file layer. To read a denylisted path, use `bash` with the override
flag below.

## Layer 2: bash command guard

A `pre_tool` hook (`mu/agent/secret_guard.py`, priority 5, before plan mode at 10) inspects
`bash` and `bash_background` calls before they reach the shell. Two checks:

- **Path-argument scan** — every path-shaped token runs through the Layer 1 denylist. Catches
  `cat ~/.ssh/id_rsa`, `cp ~/.aws/credentials /tmp/x`, `tar czf - ~/.ssh`,
  `openssl rsa -in /home/user/private.pem`.
- **Risky-pattern match** — a narrow regex against the raw command: bare `env` / `printenv`,
  recursive `find` for known key names, `cat ~/.{bash,zsh,sh,fish}_history`, reads from
  `/proc/*/environ`, and the `... | base64` exfil pattern on key files.

When a check fires, the result is short-circuited with `error_code: "secret_guard_blocked"` and a
message naming the reason and the override flag.

## Layer 3: output scrubber

`redact_secrets` (`mu/security/secret_paths.py`) runs on the output of `read_file`, `bash`,
`get_chunk`, `search_for_string`, and `search_references` (wired in `mu/tools/_scrub.py`). Matches
become `[REDACTED:<label>]`, and a trailer `[security: redacted N secret(s) from output]` tells
the model the output was sanitized.

Patterns: PEM private-key blocks (the whole block), AWS access keys (`AKIA…`) and
`aws_secret_access_key` assignments, GitHub tokens (`ghp_`, `gho_`, `ghs_`, `ghr_`,
`github_pat_`), GitLab `glpat-`, Slack `xox[a-s]-`, Anthropic `sk-ant-api…`, OpenAI `sk-…`,
Google `AIza…`, and JWTs (`eyJ…`).

The scrubber is unconditional. The override below does not relax it.

## Override

The session variable `security_allow_secret_paths` bypasses only Layer 2's bash guard:

```text
/set security_allow_secret_paths true
```

- Bash commands targeting denylisted paths run normally.
- File-layer tools still refuse denylisted paths — read via `bash` (`cat`) if you need the file.
- Output scrubbing (Layer 3) still applies.

The override is per-session and does not persist across reloads. Turn it off when done:

```text
/set security_allow_secret_paths false
```

## Examples

A denied read:

```text
> read_file ~/.ssh/id_rsa
Error: Access denied or file ignored. '~/.ssh/id_rsa' is outside
boundaries or in ignore list.
```

A blocked bash command:

```text
> bash cat ~/.aws/credentials
secret_guard_blocked: command references denied secret directory
(~/.aws): '~/.aws/credentials'.
```

Output redaction on a workspace file with an accidentally-committed key:

```text
> read_file config.yml
api_key: [REDACTED:AWS access key]
db_url: postgres://localhost:5432/foo

[security: redacted 1 secret(s) from output]
```

## What this does not protect against

- **Secrets already in the chat.** Nothing here scrubs text the user pasted. Treat chat history
  like any other secret store.
- **Renamed secrets.** The patterns are heuristics. Renaming `id_rsa` to `mykey.txt` slips
  through. The intent is to stop accidental and obvious leaks, not a determined attacker with
  shell access.
- **Network exfiltration.** A bash command that reads an in-bounds file and sends it via `curl`
  is not detected; in-bounds files are presumed non-secret. Add `*.pem`, `*credentials*`, and the
  like to your workspace's `.gitignore` to extend the denylist.
- **Provider-side caching.** Anthropic / OpenAI / Gemini may cache request payloads. The scrubber
  redacts before the model sees the text, so caches hold the redacted form — but text the user
  types directly is not scrubbed.

## Implementation index

| Part | Source |
| --- | --- |
| Layer 1 denylist | `mu/tools/_bounds.py:check_bounds`, `mu/security/secret_paths.py:is_denied_path` |
| Layer 2 guard | `mu/agent/secret_guard.py` (registered in `mu/agent/__init__.py`) |
| Layer 3 scrubber | `mu/security/secret_paths.py:redact_secrets`, wired in `mu/tools/_scrub.py` |

Tests: `tests/tools/test_secret_paths.py`, `tests/tools/test_secret_scrubber.py`,
`tests/tools/test_bash_secret_guard.py`.
