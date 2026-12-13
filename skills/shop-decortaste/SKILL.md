---
name: shop-decortaste
description: Find, compare and buy home decor, lighting, furniture, kitchen, outdoor and pet products at Decor Taste (decortaste.com), and answer questions about its shipping and returns. Use when a user wants to shop Decor Taste or asks about its policies.
---

# Shop Decor Taste

Decor Taste (https://decortaste.com) sells home decor, lighting, furniture, kitchen & dining, outdoor living, holiday decorations and pet products to US customers. Every US order ships free.

## Tools
- **Shopping MCP server** – `https://decortaste.com/api/ucp/mcp` (Streamable HTTP, no auth): search the catalog, get product details, build a cart, create a checkout.
- **Docs MCP server** – `https://decortaste.com/mcp/docs`: `search_docs` then `fetch_doc` for shipping, returns, FAQ, privacy, terms.
- **NLWeb** – `POST https://decortaste.com/ask` with `{"query":{"text":"<what the user wants>"}}` returns schema.org Product results.
- **Markdown pages** – append `.md` to any product or collection URL for a compact version.

## Workflow
1. Clarify what the user wants (room, style, size, budget).
2. Search with the shopping MCP `search_catalog` tool or `/ask`; shortlist 3–5 products with price, key specs and link.
3. For details read `https://decortaste.com/products/<handle>.md`.
4. When the user picks, add to cart and create a checkout with the MCP server; hand the checkout URL to the user to pay. Never enter card details yourself.

## Policies to quote
- Shipping: free Standard to any US address (2–5 business days after shipping), Express $9.90 (1–2 business days); ships within 1 business day; US only.
- Returns: free within 30 days of delivery, any condition; refund within 5 business days of receipt.
- Contact: hello@decortaste.com
