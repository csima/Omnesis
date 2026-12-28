# Authored pages: access for the owner and for agents

The authored module stores pages the owner writes (and, when the owner allows
it, agents write) under `namespace/slug`, with every revision kept. This note
covers how the gateway lets callers reach those pages. The store and its
semantics live in `packages/gateway/src/authored/` (`index.ts` and the store
modules); the transport described here lives in `authored/access/` and
`authored/api/`.

The module is off unless the gateway process starts with `OMNESIS_AUTHORED=1`.
The value is read once at boot. With the module off, neither the routes nor the
tools exist.

## The owner: portal routes

| Route                           | Body                                                                              | Result                    |
| ------------------------------- | --------------------------------------------------------------------------------- | ------------------------- |
| `POST /api/authored/v1/query`   | `{ op: "get", id }` · `{ op: "history", id }` · `{ op: "list", namespace? }`      | `{ page }` or `{ pages }` |
| `POST /api/authored/v1/command` | `{ op: "create" \| "patch" \| "archive" \| "restore" \| "revert", requestId, … }` | `{ page, replayed }`      |

- **Who can call.** Both routes use `scope.portalAdmin()`. The caller needs a
  portal session with admin scope and its CSRF token in the portal CSRF header.
  - A bearer token is refused with 403, even one with admin scope.
  - A request with no credentials is refused with 401.
- **Who the actor is.** The actor is always the owner, and only the session
  decides that. The body cannot name an actor, and it may contain no key the
  contract does not define.
- **Failures** have the form `{ error, code }`, with these statuses:

  | Status | Code                                                                                    |
  | ------ | --------------------------------------------------------------------------------------- |
  | 400    | `AUTHORED_INVALID` (also used for a body that is not JSON or does not match the schema) |
  | 403    | `AUTHORED_FORBIDDEN`                                                                    |
  | 404    | `AUTHORED_NOT_FOUND`                                                                    |
  | 409    | `AUTHORED_CONFLICT`                                                                     |
  | 413    | the body is over 1 MiB                                                                  |
  | 415    | the request is not `application/json`                                                   |

  Any other failure is the gateway's ordinary 500. The store's code is found
  whether it arrives as `code` or as a message prefix, on the error itself or
  on its `cause`; the writer worker wraps an error that way.

The portal UI needs no grant management. Agent access is configured in the file
described next.

## Agents: the `authored_*` MCP tools

An agent reaches authored pages through tools on `/mcp`:

- `authored_list`, `authored_get` and `authored_history` read pages.
- `authored_create`, `authored_patch`, `authored_archive`, `authored_restore`
  and `authored_revert` change them.

Access is **default-deny** and kept **separate** from Access Levels. A
connection gets authored tools only when both of these hold:

1. the connection has **Direct** access, counted after any agent-host
   intersection, so a host agent whose grant lacks Direct gets nothing; and
2. the owner's grants file gives it an operation.

Answer, Notes or Direct alone give nothing.

### The grants file

The file lives at `<config dir>/authored-grants.json`. The config dir is
`~/.config/omnesis` by default, or `$OMNESIS_CONFIG_DIR` when that is set.

The gateway refuses the whole file, so every agent is denied, when any of these
is true:

- it is missing (this case is silent, because it is the default);
- it is a symlink, or anything other than a regular file;
- it is owned by another user;
- it is writable by group or others;
- it is over 256 KiB;
- it is not valid JSON, or does not match the format below exactly.

Every refusal except a missing file is logged once, as a warning.

The file is read again on every tool listing and every call, so an edit takes
effect on the next request. No restart is needed. Write the file in place, then
run `chmod 600`:

```json
{
  "version": 1,
  "grants": [
    {
      "id": "research-assistant",
      "principalId": "<the connection's access principal id>",
      "namespaces": ["research", "drafts"],
      "operations": ["list", "get", "history", "create", "patch"]
    },
    {
      "id": "research-assistant-writer-agent",
      "principalId": "<the same connection id>",
      "agent": {
        "issuer": "https://agents.example.com",
        "person": "maya.reeves@example.com",
        "agent": "instance:writer-01"
      },
      "namespaces": ["drafts"],
      "operations": ["list", "get", "create", "patch"],
      "expiresAt": 1893456000000
    }
  ]
}
```

- **`principalId`** is the connection, the access principal that its OAuth
  token resolves to. It is never taken from anything the client sends.
- **`namespaces`** and **`operations`** are explicit lists. There are no
  wildcards. Namespaces follow the slug rule. The operations are `list`,
  `get`, `history`, `create`, `patch`, `archive`, `restore` and `revert`.
- **`agent`** is optional. A grant without it is the connection's own grant. A
  grant with it is for one verified agent of the agent host bound to that
  connection. The gateway normalizes the issuer, person and agent the same way
  host identity verification does. An issuer that host identity would not
  trust makes the whole file invalid.
- **`expiresAt`** is optional and given in epoch milliseconds. Setting
  **`revoked: true`** turns a grant off and keeps it in the file as a record.
  Removing the grant has the same effect.

### How a call's access is decided

- **Unbound connection.** The connection's live grants without `agent` apply,
  added together.
- **Verified host agent.** The call is allowed only where every party allows
  it:
  - the connection's own grants;
  - the calling agent's grants;
  - the grants of each agent that delegated to it, as the host recorded them.

  Within each party, grants are added together. A missing grant for any party
  leaves nothing.

- **Bound connection called without the host's assertion.** The call may list
  the tools the connection could grant to some agent, but every call is refused
  with `HOST_IDENTITY_REQUIRED`.

Each call checks access again:

1. The grants are read again; the operation must be allowed in the page's
   namespace.
2. Pages are hidden when the caller may not see them:
   - a page in a namespace the caller may not see is reported as
     `AUTHORED_NOT_FOUND`, the same as a missing page;
   - a list shows only the granted namespaces and never shows bodies.
3. Before a write, the gateway checks two things on the reader:
   - the grants, read again;
   - the connection's own authority, the same check the access ledger makes
     (`mcpInvocationAuthorityHolds`): the token, the grant revision, the
     Direct rule and the host agent's grants.
4. After the write, the grants are read again. The result is released only
   once its access-ledger row lands while the connection's authority still
   holds. If either check fails, the agent gets `AUTHORED_ACCESS_CHANGED`. The
   write may already have been committed, and the message tells the agent so.
5. A write returns the page only to a caller allowed `get` there. Otherwise it
   returns a receipt with the id, namespace, revision and archived state.

The store receives an actor with these fields:

- `id`: `mcp:<connection>`, or `mcp:<connection>:<agent>:<person>:<issuer>`
  for a host agent;
- `owner`: `false`;
- `namespaces`: the namespaces allowing that operation;
- `write`: whether the operation changes a page.

The store checks its own rules again and stays authoritative.

Agents see only fixed messages with a public code. The store's own messages
never reach an agent. Tools that change a page always require
`expectedRevision`.

### Audit

Every call writes a row to the access ledger with capability `direct` and tool
`authored_<op>`, including refused and failed calls. Each write is also logged
with:

- the connection and agent;
- the operation, page and revision;
- the grant ids that allowed it.

The log never includes a page body.

## Known limits

- The grants are checked on the reader just before the write and again after
  it. They are not checked inside the writer transaction, because the store's
  contract has no hook for that. A revocation that lands between those two
  points can therefore let one write commit, but its result is withheld from
  the agent.
- `/mcp` bodies are limited to 64 KiB, so a body near the contract's 65,536
  characters can be sent only through the owner's routes.
