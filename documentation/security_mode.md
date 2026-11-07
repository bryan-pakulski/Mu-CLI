# Security mode

Security mode runs a vulnerability audit that records scope, reviewed attack
surface, hypotheses, executed proofs, fixes, regression checks and observations.
Switch in via `/mode security`.

A finding is only trusted when a reproducible proof runs and its exploit markers
appear; a fix is only trusted when the patched tree re-runs the proof with those
markers gone and regressions passing. The active scan belongs to the session and
reopens after a restart; sharing a workspace does not silently select another
session's scan.

## Session flow

1. Create or open a scan (`/security scan <name>`, `create_security_report`).
2. Set the scope — in-scope paths, entry points, trust boundaries, assets,
   attacker — with `set_security_scope`. Scope freezes once surface review or
   findings exist; start another scan to expand it.
3. Discover entry points and sinks with `scan_attack_surface`; record each item
   as reviewed-clean, a finding or an observation (`review_surface_item`).
4. Raise a finding (`add_security_finding`) with its exploit path, CWE and CVSS.
5. Prove it: `attach_security_proof`, then `verify_security_proof` (every marker
   and the expected exit must match), then `confirm_security_severity`.
6. Remediate: `attach_remediation_patch`, apply it with the usual editing tools,
   then `verify_remediation`.
7. Approve (`approve_security_finding`) or refute (`refute_security_finding`).
8. Generate the report with `security_report`.

Scan status advances from `scanning` through `verifying` to `complete` when
findings are settled and discovered items reviewed.

## Commands

```text
/security scan API audit
/security status
/security list
/security open <scan_id>
/security scope [<JSON>]
/security coverage
/security report
/security runner host | docker | auto
```

`/security scope <JSON>` accepts the scope fields directly. Scans live in
`documentation/security_scan_<id>/`; session mode state stores the active scan
pointer and revision. The browser API always resolves the requested session.

## Tools

| Tool | Contract |
| --- | --- |
| `create_security_report`, `open_security_report`, `list_security_reports` | Create, select or discover scans. |
| `set_security_scope` | Record paths and threat model before review. |
| `scan_attack_surface` | Discover entry points and common sinks; optional patterns are literal substrings. |
| `review_surface_item` | Record reviewed-clean, finding or observation with a note. |
| `add_observation` | Record hardening advice without claiming an exploit. |
| `add_security_finding` | Require exploit path, CWE, valid affected `path:line` locations, CVSS 3.1 base vector and rationale. Reuse duplicate CWE/sink locations. |
| `attach_security_proof` | Declare command, expected exit, exploit markers, a distinct probe-ran marker and all PoC files/dependencies. |
| `verify_security_proof` | Execute the probe; expected exit and all markers must match. Timeouts and self-modifying PoCs fail. |
| `confirm_security_severity` | Reconfirm the vector against the proof's demonstrated impact. |
| `attach_remediation_patch` | Attach a unified diff and regression check commands after a verified proof. Apply it separately with the usual editing tools. |
| `verify_remediation` | Check patch hunks against the working-tree diff from HEAD; the frozen PoC must execute, every exploit marker must be absent, and all regressions must pass. |
| `approve_security_finding` | Require both verifications and severity confirmation; recheck PoC and patched-file integrity. |
| `refute_security_finding` | Record why an unapproved hypothesis was rejected. |
| `get_security_state`, `security_report` | Inspect the ledger or generate its Markdown report. |

Approved and refuted records are final. Reattaching or rerunning a proof clears
the old remediation and severity confirmation; changing a frozen PoC forces
re-proof.

CVSS scores are computed from the eight base metrics, not an independently chosen
severity. CVSS is owned by FIRST and used by permission; see the
[CVSS 3.1 specification](https://www.first.org/cvss/v3.1/specification-document).

Surface discovery is not exhaustive: read surrounding code and follow
attacker-controlled input across trust boundaries. Changed surface snippets lose
their old reviewed mark. The report shows coverage gaps and unsettled hypotheses
separately from approved findings. A patch that merely crashes the program,
removes the probe marker, leaves even one exploit marker, or fails regressions is
not a verified fix. Patch verification needs a Git workspace with a HEAD commit
and the proposed changes still present in the working-tree/index diff.

## Host and container execution

On a host workspace, Docker is the default: the `mucli-job-runtime:latest` image
runs against a disposable copy with network disabled, dropped capabilities, no new
privileges, CPU/memory/process limits and a timeout. VCS metadata and protected
files are excluded. Prepare the runtime image with `mucli jobs setup`.

The user may choose host execution **for the current scan** (`/security runner
host | docker | auto`, or the Risk tab):

- `docker` — the sandboxed default.
- `host` — runs can change the real workspace and use the host network.
- `auto` — selects Docker and revokes host consent; there is no silent fallback
  when Docker is unavailable.

The runner choice is session-owned, persists across restart, and does not carry
into another scan or another session that opens the same scan. It is not a model
tool. For container sessions, commands execute in the existing session container
under that container's filesystem and network policy.

Every PoC and remediation execution requires human approval, including under
YOLO. The preview shows the runner, working directory, command, PoC file contents
and hashes, and the patch and regression commands. Changed preview inputs require
another approval. Mobile can approve or refute findings and cancel a pending run,
but PoC execution approval requires desktop command review.

The shared `run_check` runner uses `bash -c`, removes credential-shaped
environment variables and shell startup/loader hooks, applies the bash secret
guard (directly invoked scripts too), redacts output and bounds run time. This is
a static check, not a sandbox for host code: use fabricated data, declare every
PoC dependency and review scripts before running them. Commands should use
workspace-relative paths; Docker's workspace root is `/workspace`. All security
writes and command runs are blocked in plan mode; state and discovery reads stay
available.

## Evidence and files

Every run has its own directory under `proofs/<finding_id>/<run>/`, with redacted
output, `CheckRun` metadata and a hashed script bundle. Earlier runs are retained;
the shared result store keeps full output while context excerpts stay bounded.
Patches live in `patches/`. `security_report` writes `REPORT.md` and
`findings/<id>.md`, with scope, coverage, approved findings, refuted hypotheses,
observations and evidence links.

## Panel and mobile

The web panel has Risk, Findings, Coverage and Report tabs, finding sheets, run
history and expanded report/diff views. The Risk tab also sets the runner.
Android shows findings, CVSS, coverage, observations and run sheets; decisions use
the same engine gates.

See [security_controls.md](security_controls.md) for always-on harness
protections.
