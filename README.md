# Decor Taste – agent kit

[Decor Taste](https://decortaste.com) is a US online store for home decor, lighting, furniture, kitchen & dining, outdoor living, holiday decorations and pet products. Every US order ships free; returns are free for 30 days.

This repository is the public **agent kit** for the store: everything an AI agent or developer needs to shop decortaste.com programmatically.

| Interface | Address | Auth |
| --- | --- | --- |
| Shopping MCP server (catalog search, cart, checkout) | `https://decortaste.com/api/ucp/mcp` | none |
| Store docs MCP server (shipping, returns, policies) | `https://decortaste.com/mcp/docs` | none |
| NLWeb natural-language search | `POST https://decortaste.com/ask` | none |
| A2A agent | `https://decortaste.com/a2a` ([agent card](https://decortaste.com/.well-known/agent-card.json)) | none |
| Markdown version of any page | add `.md` to the URL, or `Accept: text/markdown` | none |
| Agent resource catalog (ARD) | https://decortaste.com/.well-known/ard.json | – |
| API catalog (RFC 9727) | https://decortaste.com/.well-known/api-catalog | – |
| OpenAPI | https://decortaste.com/openapi.json | – |
| Schema Feeds | https://decortaste.com/schemamap.xml | – |
| llms.txt | https://decortaste.com/llms.txt | – |

Auth details: [auth.md](https://decortaste.com/auth.md) · Pricing: [pricing.md](https://decortaste.com/pricing.md)

## Contents
- [`AGENTS.md`](AGENTS.md) – instructions for AI coding agents working with this repo and the store
- [`skills/shop-decortaste/SKILL.md`](skills/shop-decortaste/SKILL.md) – agent skill: how to shop Decor Taste
- [`plugin.json`](plugin.json) – Agent Plugin manifest (skill + MCP servers)
- [`server.json`](server.json) – MCP Registry entry for `com.decortaste/shop`
- [`docs-server.json`](docs-server.json) – MCP Registry entry for `com.decortaste/docs`
- [`edge/worker.js`](edge/worker.js) – the Cloudflare Worker that serves the agent endpoints in front of the Shopify store
- [`edge/indexnow-worker.js`](edge/indexnow-worker.js) – IndexNow submitter, twice an hour; reads changes from the Shopify Admin API (not deployed until its credentials are set)

## Quick start (MCP)
```json
{
  "mcpServers": {
    "decortaste": { "type": "http", "url": "https://decortaste.com/api/ucp/mcp" },
    "decortaste-docs": { "type": "http", "url": "https://decortaste.com/mcp/docs" }
  }
}
```

Operated by KOL DEALS LTD, Nicosia, Cyprus · hello@decortaste.com
