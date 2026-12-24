# Collector setup permission check

Companion to [agent-framework#1474](https://github.com/csima/agent-framework/issues/1474). On macOS an explicit setup asks the running collector to make its protected reads once, and reports the outcome. Linux does nothing.

## Contract `collector-setup-permissions/1`

A host that wants to use the check probes for it first:

```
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

- `request.json`: `{ version, id, expiresAt }`. The collector claims it by renaming it before any probe, so a crash, a denial or a restart never repeats the check. An expired request has no effect. The CLI withdraws an unclaimed one when it stops waiting.
- `receipt.json`: `{ version, requestId, executable, sources, complete }`. `complete: false` means checks were still running. A receipt for another request is ignored.

Neither file holds source content. Providers declare what is probed (`permissionRequirements` with a Full Disk Access action, and `probePermissionAccess`). No Contacts, Calendar, Photos or Automation framework prompt is requested.

## Coverage

Linux fixtures cover the request and report seams, a real collector process probing the real source declarations against a throwaway home, and the installer against a recording CLI: supported, unsupported, failing, rerun and Linux. They establish nothing about how macOS attributes or grants access; that needs a real Mac.
