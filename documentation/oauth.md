# OAuth

OAuth 2.1 authorization code provider with PKCE — used to protect MCP, Workers, or any HTTP endpoint.

## What it is

Cloudflare Workers OAuth Provider is a library for issuing OAuth 2.1 tokens from a worker. `open-cloud` ships the same capability as a first-class service: register a client, run the authorization code flow (with PKCE required), validate bearer tokens. Storage is SQLite at `{dataDir}/oauth.sqlite`.

- Authorization code + PKCE (RFC 7636) mandatory
- Bearer tokens, configurable TTL
- Redirect-URI allowlist per client, exact-match only

## How to use

Enable:

```typescript
new PlatformServer({
  services: {
    oauth: {
      routePrefix: "/__oauth",
      tokenTtlSeconds: 3600,
      clients: [
        { id: "my-app", redirectUris: ["http://localhost:3000/callback"] },
      ],
    },
  },
});
```

Endpoints served:

| Path | Description |
|------|-------------|
| `GET /__oauth/authorize` | Start the auth flow |
| `POST /__oauth/token` | Exchange code for token |
| `GET /__oauth/userinfo` | Token validation endpoint |

## API

Library surface:

```typescript
interface OAuthProvider {
  authorize(req: AuthorizeRequest): Promise<{ code: string; redirectUri: string }>;
  token(req: TokenRequest): Promise<{ access_token: string; token_type: "bearer"; expires_in: number }>;
  introspect(token: string): Promise<{ active: boolean; sub?: string; scope?: string }>;
}
```

## Official Cloudflare and OAuth docs

- **OAuth 2.1 draft** — https://datatracker.ietf.org/doc/html/draft-ietf-oauth-v2-1
- **PKCE (RFC 7636)** — https://datatracker.ietf.org/doc/html/rfc7636
- **Cloudflare Workers OAuth Provider** — https://github.com/cloudflare/workers-oauth-provider

## Our docs

- **PKCE required** — `code_challenge_method=S256` only; `plain` is rejected.
- **Redirect URI** — exact string match, no partial. Register every callback URL you use.
- **Tokens** — opaque random strings; no JWT issuance to keep the surface small. Validate via `/userinfo` or `provider.introspect()`.
- **Scopes** — free-form space-separated strings stored on the grant and echoed by `introspect`.

### Implementation file map

| File | Role |
|------|------|
| `src/services/mcp.ts` | Legacy `OAuthProvider` + MCP server live together |
| `src/services/oauth/` | Effect v4 wrapper |
