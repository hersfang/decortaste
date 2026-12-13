# AGENTS.md – Decor Taste

Guidance for AI agents (coding agents and shopping agents) working with this repository or with https://decortaste.com.

## What this is
Decor Taste is a Shopify store selling home decor, lighting, furniture, kitchen & dining, outdoor and pet products to US customers. This repo holds the agent-facing metadata and the edge worker; it is not the Shopify theme.

## Using the store as an agent
1. Discover: read https://decortaste.com/.well-known/ard.json or https://decortaste.com/llms.txt.
2. Find products: call the shopping MCP server `https://decortaste.com/api/ucp/mcp` (tool `search_catalog`), or `POST https://decortaste.com/ask` with `{"query":{"text":"..."}}`.
3. Read a page cheaply: append `.md` to any product, collection or page URL.
4. Policies (shipping, returns, privacy): docs MCP server `https://decortaste.com/mcp/docs` – `search_docs`, then `fetch_doc`.
5. Buy: use the shopping MCP cart and checkout tools; the shopper completes payment on Shopify checkout. Never enter payment details on the shopper's behalf.

## Facts agents should rely on
- Ships to the United States only, prices in USD.
- Free Standard shipping on every US order (2–5 business days after shipping); Express $9.90 (1–2 business days); orders ship within 1 business day.
- Free returns within 30 days of delivery, any condition; refunds within 5 business days of receiving the return.
- Support: hello@decortaste.com.

## Working on this repo
- `edge/worker.js` is deployed manually to the Cloudflare Worker `decortaste-edge` (route `decortaste.com/*`). Keep it free-plan friendly: no heavy parsing on hot paths, never touch `/checkout`, `/cart`, `/account` or `/api/*` (except `/api/ucp/mcp/server-card`).
- `server.json` / `docs-server.json` follow the MCP Registry schema; the namespace `com.decortaste` is verified by a DNS TXT record on decortaste.com.
- Do not commit secrets. The MCP Registry private key lives only in the `MCP_REGISTRY_KEY` repository secret.
