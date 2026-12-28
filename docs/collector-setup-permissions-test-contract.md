# Collector setup permission check

Companion to [agent-framework#1474](https://github.com/csima/agent-framework/issues/1474). On macOS an explicit setup asks the running collector to make its protected reads once, and reports the outcome. Linux does nothing.

## Contract `collector-setup-permissions/1`

A host that wants to use the check probes for it first:

```
omnesis service --help                            # lists setup-permissions
omnesis service setup-permissions --help          # lists --capability
omnesis service setup-permissions --capability    # prints collector-setup-permissions/1
```

Any other answer, including a non-zero exit or the parent command's help, means the build does not support it. The host reports "not checked" or "unsupported" and infers nothing. Change the number when the files or the report change incompatibly.

`omnesis service setup-permissions [--json] [--config-dir <dir>] [--instance <name>]` writes a request, restarts the collector, waits up to 60 seconds and prints the result. With `--json` the output is one object:

| Field        | Value                                                                       |
| ------------ | --------------------------------------------------------------------------- |
| `version`    | `1`                                                                         |
| `state`      | `complete`, `timeout`, or `unavailable` (not macOS, no service, no restart) |
| `requestId`  | The request this report answers; absent when none was made                  |
| `executable` | The program that made the reads; present with a result                      |
| `sources`    | `{ scope, status }`, status `readable`, `denied` or `unavailable`           |

The exit status does not report permission: a refused or unfinished check is not a command failure.

The files live in `<configDir>/setup-permissions/` (directory `0700`, files `0600`):

- `current.json`: `{ version, id, expiresAt }` for the latest attempt, published with one atomic rename. A newer request supersedes every earlier one, claimed or not.
- `claimed-<id>`: created exclusively by the collector before any probe, so a crash, a denial or a restart never repeats the check.
- `canceled-<id>`: written by the CLI when it stops waiting, including on SIGINT, SIGTERM or SIGHUP.
- `receipt-<id>.json`: `{ version, requestId, executable, sources, complete }`. `complete: false` means checks were still running. An attempt writes only its own receipt.

Before each probe and before opening Settings, the collector checks that its attempt is current, unexpired and not canceled; otherwise it starts nothing more and reports the unprobed stores as `unavailable`. A probe or Settings open already started is not recalled. A CLI that is killed outright leaves the attempt to expire with its 60-second wait. Old attempt files are removed by a later request after an hour.

No file holds source content. Providers declare what is probed (`permissionRequirements` with a Full Disk Access action, and `probePermissionAccess`). No Contacts, Calendar, Photos or Automation framework prompt is requested.

## Coverage

Linux fixtures cover the request and report seams, a real collector process probing the real source declarations against a throwaway home, and the installer against a recording CLI: supported, unsupported, failing, rerun and Linux. The real CLI retry also runs against a fake launchd and real collector process twice, checking that each request exists before restart and receives a fresh matching receipt. A typed provider fixture covers readable, denied, unavailable and unsupported results. These tests do not yet cover request creation before the first service start, all restart failures or every installer path. They establish nothing about how macOS attributes or grants access; that needs a real Mac.
