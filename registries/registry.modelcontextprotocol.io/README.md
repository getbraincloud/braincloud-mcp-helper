# registry.modelcontextprotocol.io

Publishes **braincloud-mcp-helper** to the **official MCP Registry**
(`registry.modelcontextprotocol.io`) for public discoverability. The registry hosts
**metadata only** — the actual code ships as an npm package.

- **Server name (namespace):** `com.braincloudservers/braincloud-mcp-helper`
  (same namespace as the hosted `com.braincloudservers/braincloud-mcp`, so both list together)
- **Type:** npm package (`@braincloud/mcp-helper`), stdio transport — runs locally via
  `npx braincloud-mcp-helper`.
- **Auth to publish:** DNS domain ownership of `braincloudservers.com` — the **same key**
  used for the hosted server (see below). Not GitHub, even though the source is a public
  GitHub repo; the namespace is a domain we control.

Published metadata lives in [`server.json`](./server.json).

## How ownership verification works here (npm)

Two independent checks must both pass:

1. **Namespace** — you prove control of `braincloudservers.com` via DNS (the apex TXT
   record + Ed25519 key; see the hosted server's registry README).
2. **Package** — the *published* npm package must contain an `mcpName` field equal to the
   server name. This repo sets `"mcpName": "com.braincloudservers/braincloud-mcp-helper"`
   in `packages/mcp-helper/package.json`. **npm versions are immutable**, so the marker
   only takes effect once a *new* version carrying it is published to npm.

## Prerequisites

```bash
brew install mcp-publisher
```

You also need the `braincloudservers.com` signing key (`key.pem`) — the **same** key used
for the hosted server, stored in the team password manager. There is one key per namespace;
do **not** generate a new one here (that would require replacing the DNS TXT record).

## Publish / update

The registry `version` must equal a **published** npm version whose package.json carries
the `mcpName` marker. So the order is: release to npm first, then publish metadata.

1. **Bump versions in lockstep** — set the same `X.Y.Z` in both
   `packages/mcp-helper/package.json` and `packages/cloudsync-core/package.json`, and update
   mcp-helper's exact pin on `@braincloud/cloudsync-core` to match. Set the same `X.Y.Z` in
   this `server.json` (both the top-level `version` and `packages[0].version`).
2. **Release to npm** — per [`RELEASING.md`](../../RELEASING.md): merge to `main`, then
   `git tag vX.Y.Z && git push origin vX.Y.Z` (the GitHub Action publishes to npm with
   provenance). Confirm with `npm view @braincloud/mcp-helper version`.
3. **Publish metadata** — from this directory, using the domain key from the password manager:
   ```bash
   cd registries/registry.modelcontextprotocol.io
   KEY=/path/to/braincloudservers-key.pem     # from the password manager
   PRIVATE_KEY="$(openssl pkey -in "$KEY" -noout -text | grep -A3 "priv:" | tail -n +2 | tr -d ' :\n')"

   mcp-publisher validate server.json
   mcp-publisher login dns --domain braincloudservers.com --private-key "${PRIVATE_KEY}"
   mcp-publisher publish  server.json
   ```

Verify:

```bash
curl "https://registry.modelcontextprotocol.io/v0.1/servers?search=com.braincloudservers/braincloud-mcp-helper"
```

> The MCP Registry is in **preview** — data resets are possible before GA. Listing here is
> for discovery only; it does not auto-populate any client's server list.
