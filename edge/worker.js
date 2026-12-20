// decortaste-edge – Cloudflare Worker in front of the Decor Taste Shopify store (O2O).
// Adds agent-facing features Shopify cannot serve itself and passes everything else through untouched.
//  - Markdown: Accept: text/markdown, *.md URLs, AI user agents -> Markdown version of the page
//  - Agent discovery files under /.well-known/, /auth.md, /pricing.md, /openapi.json, llms.txt indexes
//  - NLWeb /ask, a small A2A endpoint (/a2a) and a store-docs MCP server (/mcp/docs)
//  - Schema Feeds (schemamap + JSON Lines feeds) and Markdown 404s
// Checkout, cart, account, Shopify APIs and assets are never touched.

const HOST = 'decortaste.com';
const ORIGIN = `https://${HOST}`;
const SHOP = 'Decor Taste';
const ICON = `${ORIGIN}/cdn/shop/files/decor-taste-logo-light.png`;
const GITHUB = 'https://github.com/hersfang/decortaste';
const MCP_SHOP = `${ORIGIN}/api/ucp/mcp`;
const MCP_DOCS = `${ORIGIN}/mcp/docs`;
const NLWEB_VERSION = '0.55';
const BOT_UA = /(ChatGPT-User|Claude-User|Perplexity-User|OAI-SearchBot|Claude-SearchBot|PerplexityBot|GPTBot|ClaudeBot)/i;
const WBA_KEY = { kty: 'OKP', crv: 'Ed25519', x: 'SClq9ZMgv4dB05n251miQKNEVMKzPHAEtSq3Y60-um0', kid: 'Xn5AX-GlC0GcUFCZ2kuuCENopYQV5mlsLJFt1vpPCXg', use: 'sig', alg: 'EdDSA' };
const WBA_NBF = 1797120000; // 2026-12-13
const WBA_EXP = 1828656000; // 2027-12-13

// Paths that must never be modified.
const NEVER = /^\/(checkout|checkouts|cart|account|customer_authentication|api|cdn|apps|services|admin|tools|wpm@|web-pixels|sf_private_access_tokens|s\/|payments|\.well-known\/(shopify|apple|acme|oauth|openid|ucp))/;
// HTML routes that have a Markdown twin (theme templates with ?view=md).
const MD_ROUTE = /^\/(?:$|index$|products\/[^/]+$|collections(?:\/[^/]+(?:\/[^/]+)?)?$|pages\/[^/]+$|blogs\/[^/]+(?:\/[^/]+)?$|policies\/[^/]+$)/;

const STORE_FACTS = `## Store facts
- Ships to the United States only; prices in USD
- Free Standard shipping on every US order (arrives 2–5 business days after shipping); Express $9.90 (1–2 business days)
- Orders ship within 1 business day of payment
- Free returns within 30 days of delivery, any condition; refund within 5 business days of receiving the return
- Contact: hello@decortaste.com · ${ORIGIN}/pages/contact
- Operated by KOL DEALS LTD, Louki Akrita 4, Pediaios Building, Floor 4, Flat 406, Ayios Andreas, 1100 Nicosia, Cyprus`;

// ---------- helpers ----------
const UA = 'Mozilla/5.0 (compatible; DecorTaste-Edge/1.0; +https://decortaste.com/agents/llms.txt)';
// Origin fetch with a UA, one retry on bot-protection/rate-limit answers, and an edge cache for
// GET requests (ttl seconds) so agent endpoints hit the store as little as possible.
async function originFetch(u, init = {}, ttl = 0) {
  const req = new Request(u, { ...init, headers: { 'user-agent': UA, ...(init.headers || {}) } });
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const key = new Request(req.url + (req.url.includes('?') ? '&' : '?') + '__edge=' + encodeURIComponent(req.headers.get('accept') || ''), { method: 'GET' });
  if (ttl && cache) { const hit = await cache.match(key); if (hit) return hit; }
  let r = await fetch(req.clone());
  const bad = x => [403, 429, 430, 503].includes(x.status) || (x.status === 200 && /json|plain|markdown/.test(req.headers.get('accept') || '') && /text\/html/.test(x.headers.get('content-type') || '') && !/view=md/.test(req.url));
  if (bad(r)) { await new Promise(res => setTimeout(res, 600)); r = await fetch(req.clone()); }
  if (bad(r)) return new Response('origin unavailable', { status: 503 });
  if (ttl && cache && r.ok) { const copy = new Response(r.clone().body, r); copy.headers.set('cache-control', `public, max-age=${ttl}`); await cache.put(key, copy); }
  return r;
}
const json = (o, status = 200, type = 'application/json; charset=utf-8', extra = {}) =>
  new Response(JSON.stringify(o, null, 2), { status, headers: { 'content-type': type, 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=300', ...extra } });
const md = (text, status = 200, extra = {}) =>
  new Response(text, { status, headers: { 'content-type': 'text/markdown; charset=utf-8', vary: 'Accept', 'access-control-allow-origin': '*', 'x-markdown-tokens': String(Math.ceil(text.length / 4)), ...extra } });
const txt = (text, type = 'text/plain; charset=utf-8', status = 200) =>
  new Response(text, { status, headers: { 'content-type': type, 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=300' } });

function q(accept, type) {
  // returns the q value the Accept header gives to `type` (exact or wildcard), 0 if not acceptable
  let best = -1, bestSpec = -1;
  for (const part of (accept || '').split(',')) {
    const [range, ...params] = part.trim().toLowerCase().split(';');
    if (!range) continue;
    const [t, s] = range.split('/');
    const [tt, ts] = type.split('/');
    let spec = -1;
    if (t === tt && s === ts) spec = 2; else if (t === tt && s === '*') spec = 1; else if (t === '*' && s === '*') spec = 0;
    if (spec < 0 || spec < bestSpec) continue;
    let qv = 1;
    for (const p of params) { const [k, v] = p.trim().split('='); if (k === 'q') qv = parseFloat(v); }
    if (spec > bestSpec) { bestSpec = spec; best = qv; }
  }
  return best < 0 ? 0 : best;
}
function wantsMarkdown(req, url) {
  if (url.pathname.endsWith('.md')) return true;
  const accept = req.headers.get('accept') || '';
  const qmd = q(accept, 'text/markdown'), qhtml = q(accept, 'text/html');
  if (/text\/markdown/i.test(accept) && qmd > 0 && qmd >= qhtml) return true;
  const ua = req.headers.get('user-agent') || '';
  if (BOT_UA.test(ua) && !/text\/html/i.test(accept)) return true;
  return false;
}
const decode = s => s.replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).replace(/&amp;/g, '&');
const tidy = s => s.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';

// Extract readable Markdown from the <main> element of an HTML response (native streaming parser).
async function htmlMainToMd(resp) {
  let out = '', depthMain = 0, skip = 0;
  const rw = new HTMLRewriter()
    .on('main', { element(e) { depthMain++; e.onEndTag(() => { depthMain--; }); } })
    .on('main script, main style, main noscript, main svg, main template, main button, main form, main dialog', { element(e) { skip++; e.onEndTag(() => { skip--; }); } })
    .on('main h1, main h2, main h3, main h4', { element(e) { if (!skip) out += '\n\n' + '#'.repeat(+e.tagName[1]) + ' '; e.onEndTag(() => { if (!skip) out += '\n\n'; }); } })
    .on('main p, main tr, main br, main div', { element(e) { if (!skip) out += '\n'; } })
    .on('main li', { element(e) { if (!skip) out += '\n- '; } })
    .on('main *', { text(t) { if (!skip && depthMain) out += t.text; } });
  await rw.transform(resp).arrayBuffer();
  return tidy(decode(out).replace(/[ \t]+/g, ' ').replace(/\n /g, '\n'));
}

function canonicalFor(path) { return path === '/index.md' ? '/' : path.replace(/\.md$/, ''); }

async function markdownFor(req, url) {
  const htmlPath = canonicalFor(url.pathname);
  if (!MD_ROUTE.test(htmlPath)) return null;
  const src = new URL(ORIGIN + htmlPath);
  url.searchParams.forEach((v, k) => { if (k !== 'view') src.searchParams.set(k, v); });
  const isPolicy = htmlPath.startsWith('/policies/');
  if (!isPolicy) src.searchParams.set('view', 'md');
  const headers = { accept: 'text/html' };
  const r = await originFetch(src.toString(), { headers, redirect: 'follow' }, 300);
  if (r.status === 404) return notFoundMd(url.pathname);
  if (!r.ok) return null;
  let body;
  if (isPolicy) {
    body = await htmlMainToMd(r);
  } else {
    body = (await r.text()).replace(/^\s+/, '');
    if (body.startsWith('<')) return null; // template missing – fall back to HTML
    // Section-built pages have no rich-text body: take the text from the rendered page instead.
    if (htmlPath.startsWith('/pages/') && body.split('## Shopping at')[0].length < 400) {
      const page = await originFetch(ORIGIN + htmlPath, { headers }, 600);
      if (page.ok) {
        const extracted = (await htmlMainToMd(page)).replace(/^# .*\n+/, '');
        if (extracted.length > 200) {
          const title = body.split('\n')[0];
          body = `${title}\n\n${extracted}\n${body.slice(body.indexOf('## Shopping at'))}`;
        }
      }
    }
  }
  body = tidy(decode(body));
  const canonical = ORIGIN + (htmlPath === '/index' ? '/' : htmlPath);
  return md(body, 200, { link: `<${canonical}>; rel="canonical"`, 'x-robots-tag': 'noindex', 'cache-control': 'public, max-age=300' });
}

function notFoundMd(path) {
  return md(`# 404 – Page not found

There is no page at \`${path}\` on ${SHOP}.

- Home: ${ORIGIN}/ (Markdown: ${ORIGIN}/index.md)
- All collections: ${ORIGIN}/collections
- Search products: ${ORIGIN}/search?q=lamp or POST ${ORIGIN}/ask
- Site index for agents: ${ORIGIN}/llms.txt
- Sitemap: ${ORIGIN}/sitemap.xml
`, 404, { 'cache-control': 'no-store' });
}

// ---------- static documents ----------
const serverCardShop = {
  $schema: 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json',
  name: 'com.decortaste/shop',
  title: 'Decor Taste Shopping',
  description: 'Search the Decor Taste home decor catalog, build a cart and check out (US shipping).',
  version: '1.0.0',
  websiteUrl: ORIGIN,
  icons: [{ src: ICON, mimeType: 'image/png' }],
  remotes: [{ type: 'streamable-http', url: MCP_SHOP }],
  repository: { url: GITHUB, source: 'github' },
};
const serverCardDocs = {
  $schema: 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json',
  name: 'com.decortaste/docs',
  title: 'Decor Taste Store Docs',
  description: 'Search and read Decor Taste store docs: shipping, returns, FAQ, privacy, terms.',
  version: '1.0.0',
  websiteUrl: ORIGIN,
  icons: [{ src: ICON, mimeType: 'image/png' }],
  remotes: [{ type: 'streamable-http', url: MCP_DOCS }],
  repository: { url: GITHUB, source: 'github' },
};
const ardEntries = [
  { identifier: 'urn:air:decortaste.com:mcp:shop', displayName: 'Decor Taste Shopping MCP server', type: 'application/mcp-server-card+json', url: `${MCP_SHOP}/server-card`, description: serverCardShop.description, capabilities: ['search_catalog', 'cart', 'checkout'], tags: ['shopping', 'home decor', 'ecommerce'], representativeQueries: ['find a modern floor lamp under $80', 'add a wall clock to my cart', 'check out my Decor Taste cart'] },
  { identifier: 'urn:air:decortaste.com:mcp:docs', displayName: 'Decor Taste Store Docs MCP server', type: 'application/mcp-server-card+json', url: `${MCP_DOCS}/server-card`, description: serverCardDocs.description, capabilities: ['search_docs', 'fetch_doc'], tags: ['docs', 'policies'], representativeQueries: ['what is the Decor Taste return policy', 'how long does shipping take', 'does Decor Taste ship outside the US'] },
  { identifier: 'urn:air:decortaste.com:agent:assistant', displayName: 'Decor Taste Shopping Assistant (A2A)', type: 'application/a2a-agent-card+json', url: `${ORIGIN}/.well-known/agent-card.json`, description: 'A2A agent that finds products and answers store policy questions.', representativeQueries: ['find a bedside lamp with USB ports', 'what does shipping cost at Decor Taste'] },
  { identifier: 'urn:air:decortaste.com:api:nlweb', displayName: 'Decor Taste NLWeb /ask API', type: 'application/openapi+json', url: `${ORIGIN}/openapi.json`, description: 'Natural-language product search (NLWeb v0.55).', representativeQueries: ['velvet accent chair for a small living room', 'solar garden lights'] },
  { identifier: 'urn:air:decortaste.com:skill:shop-decortaste', displayName: 'Shop Decor Taste (agent skill)', type: 'text/markdown', url: 'https://raw.githubusercontent.com/hersfang/decortaste/main/skills/shop-decortaste/SKILL.md', description: 'Agent skill describing how to shop decortaste.com.', representativeQueries: ['buy home decor from Decor Taste', 'compare lamps at Decor Taste'] },
  { identifier: 'urn:air:decortaste.com:plugin:decortaste', displayName: 'Decor Taste agent plugin', type: 'application/json', url: 'https://raw.githubusercontent.com/hersfang/decortaste/main/plugin.json', description: 'Agent Plugin bundling the Decor Taste skill and MCP servers.', representativeQueries: ['install the Decor Taste shopping plugin'] },
];
const TRUST = { identity: `did:web:${HOST}`, publisher: 'KOL DEALS LTD', verificationMethod: `did:web:${HOST}#${WBA_KEY.kid}`, provenance: { source: GITHUB, license: 'MIT' } };
for (const e of ardEntries) e.trustManifest = TRUST;
const ard = {
  '@context': 'https://agenticresourcediscovery.org/context/v1',
  version: '1.0',
  publisher: { name: SHOP, url: ORIGIN, legalName: 'KOL DEALS LTD', contact: 'hello@decortaste.com' },
  updatedAt: '2026-12-13T00:00:00Z',
  entries: ardEntries,
};
const aiCatalog = {
  specVersion: '1.0',
  version: '1.0',
  name: SHOP,
  url: ORIGIN,
  description: 'Agent resources for decortaste.com, a US home decor, lighting and furniture store.',
  servers: [
    { name: serverCardShop.name, title: serverCardShop.title, url: MCP_SHOP, card: `${MCP_SHOP}/server-card`, transport: 'streamable-http' },
    { name: serverCardDocs.name, title: serverCardDocs.title, url: MCP_DOCS, card: `${MCP_DOCS}/server-card`, transport: 'streamable-http' },
  ],
  agents: [{ name: 'Decor Taste Shopping Assistant', card: `${ORIGIN}/.well-known/agent-card.json` }],
  apis: [{ name: 'NLWeb ask', url: `${ORIGIN}/ask`, openapi: `${ORIGIN}/openapi.json` }],
  skills: [{ name: 'shop-decortaste', url: ardEntries[4].url }],
  entries: ardEntries,
};
const didDoc = {
  '@context': ['https://www.w3.org/ns/did/v1', 'https://w3id.org/security/suites/jws-2020/v1'],
  id: `did:web:${HOST}`,
  alsoKnownAs: [ORIGIN, GITHUB],
  verificationMethod: [{ id: `did:web:${HOST}#${WBA_KEY.kid}`, type: 'JsonWebKey2020', controller: `did:web:${HOST}`, publicKeyJwk: { kty: WBA_KEY.kty, crv: WBA_KEY.crv, x: WBA_KEY.x } }],
  assertionMethod: [`did:web:${HOST}#${WBA_KEY.kid}`],
  service: [{ id: `did:web:${HOST}#ard`, type: 'AgentResourceDiscovery', serviceEndpoint: `${ORIGIN}/.well-known/ard.json` }],
};
const skillsIndex = {
  $schema: 'https://agentskills.io/schemas/index.v1.json',
  version: '1.0',
  publisher: { name: SHOP, url: ORIGIN },
  skills: [
    { name: 'shop-decortaste', description: 'Shop decortaste.com: search the home decor, lighting and furniture catalog, read product details, answer shipping and return questions, and build a cart for checkout (US only).', url: `${ORIGIN}/.well-known/agent-skills/shop-decortaste/SKILL.md`, source: 'https://raw.githubusercontent.com/hersfang/decortaste/main/skills/shop-decortaste/SKILL.md', tags: ['shopping', 'home decor', 'ecommerce'] },
  ],
};
const skillMd = `---
name: shop-decortaste
description: Shop decortaste.com (US home decor, lighting, furniture). Use when a user wants to find, compare or buy home decor products, or asks about Decor Taste shipping and returns.
---

# Shop Decor Taste

## When to use
- The user wants home decor, lamps and lighting, furniture, kitchen & dining, outdoor or pet products shipped to a US address.
- The user asks about a Decor Taste order, shipping cost, delivery time or returns.

## How
1. Search: shopping MCP server ${MCP_SHOP} (tool search_catalog), or GET ${ORIGIN}/v1/search?q=..., or POST ${ORIGIN}/ask.
2. Details: GET ${ORIGIN}/v1/products/{handle} or add .md to a product URL.
3. Policies: docs MCP server ${MCP_DOCS} (search_docs, fetch_doc).
4. Buy: build the cart with the shopping MCP server; the shopper pays on Shopify checkout. Never enter payment details for the shopper.

${STORE_FACTS}
`;
const mcpJson = { servers: aiCatalog.servers.map(s => ({ name: s.name, title: s.title, url: s.url, transport: s.transport, card: s.card })) };
const agentCard = {
  protocolVersion: '0.3.0',
  name: 'Decor Taste Shopping Assistant',
  description: 'Finds home decor, lighting and furniture products at decortaste.com and answers questions about shipping, returns and orders.',
  url: `${ORIGIN}/a2a`,
  preferredTransport: 'JSONRPC',
  version: '1.0.0',
  iconUrl: ICON,
  documentationUrl: `${ORIGIN}/auth.md`,
  provider: { organization: 'KOL DEALS LTD (Decor Taste)', url: ORIGIN },
  capabilities: { streaming: false, pushNotifications: false, stateTransitionHistory: false },
  defaultInputModes: ['text/plain'],
  defaultOutputModes: ['text/plain', 'application/json'],
  skills: [
    { id: 'product-search', name: 'Product search', description: 'Find products by description with prices, availability and links.', tags: ['shopping', 'home decor', 'search'], examples: ['a floor lamp with shelves under $80', 'outdoor solar string lights'] },
    { id: 'store-policies', name: 'Store policies', description: 'Answer questions about shipping, delivery times, returns and refunds.', tags: ['shipping', 'returns'], examples: ['How much is shipping?', 'What is your return policy?'] },
  ],
};
const apiCatalog = {
  linkset: [
    { anchor: `${ORIGIN}/.well-known/api-catalog`, item: [{ href: `${ORIGIN}/v1`, type: 'application/json', title: 'Decor Taste REST API v1' }, { href: `${ORIGIN}/ask`, title: 'NLWeb ask' }, { href: MCP_SHOP, title: 'Shopping MCP server' }, { href: MCP_DOCS, title: 'Store docs MCP server' }, { href: `${ORIGIN}/a2a`, title: 'A2A agent' }] },
    { anchor: `${ORIGIN}/v1`, 'service-desc': [{ href: `${ORIGIN}/openapi.json`, type: 'application/openapi+json' }], 'service-doc': [{ href: `${ORIGIN}/docs`, type: 'text/html' }], status: [{ href: `${ORIGIN}/v1/health`, type: 'application/json' }] },
    { anchor: `${ORIGIN}/ask`, 'service-desc': [{ href: `${ORIGIN}/openapi.json`, type: 'application/openapi+json' }], 'service-doc': [{ href: `${ORIGIN}/auth.md`, type: 'text/markdown' }, { href: GITHUB, type: 'text/html' }], status: [{ href: `${ORIGIN}/`, type: 'text/html' }] },
    { anchor: MCP_SHOP, 'service-desc': [{ href: `${MCP_SHOP}/server-card`, type: 'application/json' }], 'service-doc': [{ href: `${ORIGIN}/auth.md`, type: 'text/markdown' }] },
    { anchor: MCP_DOCS, 'service-desc': [{ href: `${MCP_DOCS}/server-card`, type: 'application/json' }], 'service-doc': [{ href: `${ORIGIN}/auth.md`, type: 'text/markdown' }] },
    { anchor: `${ORIGIN}/a2a`, 'service-desc': [{ href: `${ORIGIN}/.well-known/agent-card.json`, type: 'application/json' }] },
  ],
};
const ERR_REF = { $ref: '#/components/schemas/Error' };
const errResp = d => ({ description: d, headers: { RateLimit: { $ref: '#/components/headers/RateLimit' } }, content: { 'application/json': { schema: ERR_REF } } });
const stdErrors = { 400: errResp('Invalid parameter'), 404: errResp('Not found'), 429: { ...errResp('Rate limit exceeded'), headers: { 'Retry-After': { schema: { type: 'integer' } }, RateLimit: { $ref: '#/components/headers/RateLimit' } } }, 500: errResp('Server error'), 503: errResp('Store temporarily unavailable') };
const okResp = (d, ref) => ({ description: d, headers: { RateLimit: { $ref: '#/components/headers/RateLimit' }, 'RateLimit-Policy': { $ref: '#/components/headers/RateLimitPolicy' } }, content: { 'application/json': { schema: { $ref: `#/components/schemas/${ref}` } } } });
const openapi = {
  openapi: '3.1.0',
  info: {
    title: 'Decor Taste agent API', version: '1.0.0',
    description: 'Read-only REST API (v1), NLWeb search and product feeds for decortaste.com. No authentication required. Versioning: the major version is in the URL path (/v1); breaking changes ship as /v2 and /v1 stays available for at least 12 months after /v2 is announced. Deprecation policy: a deprecated endpoint is marked deprecated in this spec, announced at https://decortaste.com/docs#deprecation, and answers with Deprecation and Sunset headers until it is removed; nothing in v1 is deprecated today. Rate limit: about 120 requests per minute per client IP, enforced best-effort at each edge location and reported with RFC RateLimit headers. Errors use a typed JSON error object.',
    contact: { email: 'hello@decortaste.com', url: `${ORIGIN}/docs` }, license: { name: 'MIT', url: `${GITHUB}/blob/main/LICENSE` },
  },
  externalDocs: { url: `${ORIGIN}/docs` },
  servers: [{ url: ORIGIN }],
  paths: {
    '/v1/products': { get: { summary: 'List products (cursor pagination)', operationId: 'listProducts', parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 25 } }, { name: 'cursor', in: 'query', description: 'next_cursor from the previous page', schema: { type: 'string' } }], responses: { 200: okResp('A page of products', 'ProductPage'), ...stdErrors } } },
    '/v1/products/{handle}': { get: { summary: 'Get one product', operationId: 'getProduct', parameters: [{ name: 'handle', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: okResp('The product', 'ProductResult'), ...stdErrors } } },
    '/v1/collections': { get: { summary: 'List collections (cursor pagination)', operationId: 'listCollections', parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 50 } }, { name: 'cursor', in: 'query', schema: { type: 'string' } }], responses: { 200: okResp('A page of collections', 'CollectionPage'), ...stdErrors } } },
    '/v1/search': { get: { summary: 'Search products by text', operationId: 'searchProducts', parameters: [{ name: 'q', in: 'query', required: true, schema: { type: 'string', minLength: 1 } }, { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 10, default: 10 } }], responses: { 200: okResp('Matching products', 'SearchResult'), ...stdErrors } } },
    '/v1/health': { get: { summary: 'API status', operationId: 'health', responses: { 200: okResp('Status', 'Health') } } },
    '/ask': {
      post: {
        summary: 'NLWeb natural-language search', operationId: 'ask',
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['query'], properties: { query: { type: 'object', required: ['text'], properties: { text: { type: 'string', description: 'What the shopper is looking for' } } }, prefer: { type: 'object', properties: { streaming: { type: 'boolean' } } }, meta: { type: 'object', properties: { version: { type: 'string' } } } } } } } },
        responses: { 200: { description: 'NLWeb answer or failure', content: { 'application/json': { schema: { type: 'object' } }, 'text/event-stream': { schema: { type: 'string' } } } }, 400: errResp('Invalid request') },
      },
    },
    '/feeds/collections.jsonl': { get: { summary: 'All collections as schema.org JSON Lines', operationId: 'collectionsFeed', responses: { 200: { description: 'JSON Lines', content: { 'application/jsonl': { schema: { type: 'string' } } } } } } },
    '/feeds/products-{page}.jsonl': { get: { summary: 'Products as schema.org JSON Lines, 250 per page', operationId: 'productsFeed', parameters: [{ name: 'page', in: 'path', required: true, schema: { type: 'integer', minimum: 1 } }], responses: { 200: { description: 'JSON Lines', content: { 'application/jsonl': { schema: { type: 'string' } } } }, 404: { description: 'No such page' } } } },
  },
  components: {
    headers: {
      RateLimit: { description: 'IETF RateLimit header: limit, remaining, reset (seconds)', schema: { type: 'string', example: 'limit=120, remaining=119, reset=60' } },
      RateLimitPolicy: { description: 'IETF RateLimit-Policy header', schema: { type: 'string', example: '120;w=60' } },
    },
    schemas: {
      Error: { type: 'object', required: ['error'], properties: { error: { type: 'object', required: ['code', 'message'], properties: { code: { type: 'string', enum: ['invalid_parameter', 'not_found', 'rate_limited', 'method_not_allowed', 'upstream_unavailable', 'internal_error'] }, message: { type: 'string' }, hint: { type: 'string' }, docs: { type: 'string', format: 'uri' } } } } },
      Pagination: { type: 'object', required: ['has_more'], properties: { next_cursor: { type: ['string', 'null'] }, has_more: { type: 'boolean' }, limit: { type: 'integer' } } },
      Price: { type: 'object', properties: { amount: { type: 'string' }, currency: { type: 'string', const: 'USD' }, compare_at: { type: ['string', 'null'] } } },
      Product: { type: 'object', required: ['handle', 'title', 'url'], properties: { handle: { type: 'string' }, title: { type: 'string' }, url: { type: 'string', format: 'uri' }, markdown_url: { type: 'string', format: 'uri' }, vendor: { type: 'string' }, product_type: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } }, price: { $ref: '#/components/schemas/Price' }, available: { type: 'boolean' }, image: { type: ['string', 'null'] }, variants: { type: 'array', items: { type: 'object', properties: { id: { type: 'integer' }, title: { type: 'string' }, sku: { type: ['string', 'null'] }, price: { type: 'string' }, available: { type: 'boolean' } } } }, description: { type: 'string' } } },
      Collection: { type: 'object', required: ['handle', 'title', 'url'], properties: { handle: { type: 'string' }, title: { type: 'string' }, url: { type: 'string', format: 'uri' }, products_count: { type: ['integer', 'null'] }, image: { type: ['string', 'null'] } } },
      ProductPage: { type: 'object', required: ['data', 'pagination'], properties: { data: { type: 'array', items: { $ref: '#/components/schemas/Product' } }, pagination: { $ref: '#/components/schemas/Pagination' } } },
      CollectionPage: { type: 'object', required: ['data', 'pagination'], properties: { data: { type: 'array', items: { $ref: '#/components/schemas/Collection' } }, pagination: { $ref: '#/components/schemas/Pagination' } } },
      ProductResult: { type: 'object', required: ['data'], properties: { data: { $ref: '#/components/schemas/Product' } } },
      SearchResult: { type: 'object', required: ['data', 'query'], properties: { query: { type: 'string' }, data: { type: 'array', items: { $ref: '#/components/schemas/Product' } } } },
      Health: { type: 'object', properties: { status: { type: 'string' }, version: { type: 'string' } } },
    },
  },
};
const authMd = `# Authentication for AI agents – Decor Taste

This guide explains how an agent gets access to ${ORIGIN}. Most of the store needs no credentials at all.

## Discover
- Agent resources: ${ORIGIN}/.well-known/ard.json (also ${ORIGIN}/.well-known/ai-catalog.json and ${ORIGIN}/.well-known/mcp.json)
- Protected-resource metadata (RFC 9728): ${ORIGIN}/.well-known/oauth-protected-resource – the authorization server is Shopify customer accounts (https://shopify.com/authentication/103225065816).
- A request that needs customer credentials is answered with HTTP 401 and a \`WWW-Authenticate: Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource"\` hint by Shopify.

## Pick a method
| Use | Method | Credentials |
| --- | --- | --- |
| Browse, search, product data, cart, checkout | anonymous | none |
| Shopping MCP server ${MCP_SHOP} (catalog, cart, checkout) | anonymous | none |
| Store docs MCP server ${MCP_DOCS} | anonymous | none |
| NLWeb ${ORIGIN}/ask, A2A ${ORIGIN}/a2a, feeds | anonymous | none |
| A shopper's own orders and account | OAuth 2.0 authorization code + PKCE via Shopify customer accounts | the shopper signs in |

\`agent_auth\` identity types: only \`anonymous\` is offered. \`identity_assertion\` (including ID-JAG, \`urn:ietf:params:oauth:token-type:id-jag\`) and \`service_auth\` are not supported, so there is no \`identity_endpoint\` to call.

## Register
No registration or API key is needed for anonymous access. For customer-account access, use OAuth 2.0 dynamic discovery from the authorization-server metadata linked in the protected-resource metadata.

## Claim
Nothing to claim for anonymous use. A shopper claims their account by signing in on the Shopify customer-account page during the OAuth flow.

## Exchange
Exchange the authorization code for tokens at the token endpoint published in the authorization-server metadata (PKCE required).

## Use the access_token
Send \`Authorization: Bearer <access_token>\` only to endpoints that ask for it. Anonymous endpoints ignore it.

## Errors
- 401 with \`WWW-Authenticate\`: credentials missing or expired – read the resource_metadata URL and start the flow.
- 404: unknown path – Markdown error bodies are returned when you send \`Accept: text/markdown\`.
- 429: slow down and retry with backoff.

## Revocation
Shoppers can sign out of all sessions from their customer account; tokens can be revoked at the authorization server's revocation endpoint. Anonymous access has nothing to revoke.

Contact: hello@decortaste.com
`;
const pricingMd = `# Decor Taste pricing

${SHOP} (${ORIGIN}) is a retail store: there are no plans, subscriptions, membership fees or API fees. You pay the listed price of each product.

## Product prices
- Every product page lists its price in USD; variants (size, color, pack) can have different prices.
- Machine-readable prices: product pages carry schema.org Product/Offer data; Markdown at <product URL>.md; JSON Lines feeds listed at ${ORIGIN}/schemamap.xml; live catalog via the shopping MCP server ${MCP_SHOP}.
- Sale prices show the original price as "was".

## Shipping
| Option | Price | Delivery after shipping |
| --- | --- | --- |
| Standard | Free on every US order, no minimum | 2–5 business days |
| Express | $9.90 | 1–2 business days |

Orders ship within 1 business day of payment. United States addresses only.

## Taxes
US sales tax is calculated at checkout where it applies.

## Returns and refunds
Free returns within 30 days of delivery, in any condition, with a prepaid label. Refunds are issued within 5 business days of receiving the return.

## Agent and API access
Free. No keys, no rate cards – see ${ORIGIN}/auth.md.
`;
const DOCS = [
  { id: 'shipping', title: 'Shipping & Delivery', path: '/pages/shipping-delivery', summary: 'Free Standard US shipping on every order, Express $9.90, ships within 1 business day, 2–5 business days delivery, US only.' },
  { id: 'returns', title: 'Returns & Refunds', path: '/pages/returns-refunds', summary: 'Free returns within 30 days of delivery in any condition, prepaid label, refund within 5 business days.' },
  { id: 'faq', title: 'FAQ', path: '/pages/faq', summary: 'Answers about shipping cost, international shipping, returns, order tracking and payment.' },
  { id: 'about', title: 'About Decor Taste', path: '/pages/about-us', summary: 'Who runs Decor Taste and what the store sells.' },
  { id: 'contact', title: 'Contact', path: '/pages/contact', summary: 'How to reach customer service: hello@decortaste.com.' },
  { id: 'privacy', title: 'Privacy Policy', path: '/policies/privacy-policy', summary: 'How Decor Taste collects and uses personal information.' },
  { id: 'terms', title: 'Terms of Service', path: '/policies/terms-of-service', summary: 'Terms that apply to using the store and buying products.' },
  { id: 'refund-policy', title: 'Refund Policy', path: '/policies/refund-policy', summary: 'Formal refund policy.' },
  { id: 'shipping-policy', title: 'Shipping Policy', path: '/policies/shipping-policy', summary: 'Formal shipping policy.' },
  { id: 'pricing', title: 'Pricing', path: '/pricing.md', summary: 'How prices, shipping costs, taxes and refunds work.' },
  { id: 'auth', title: 'Agent authentication', path: '/auth.md', summary: 'How AI agents access the store (anonymous; Shopify customer accounts for orders).' },
];

// ---------- product search (shared by /ask, /a2a) ----------
async function searchProducts(text, limit = 10) {
  const u = new URL(`${ORIGIN}/search/suggest.json`);
  u.searchParams.set('q', text);
  u.searchParams.set('resources[type]', 'product');
  u.searchParams.set('resources[limit]', String(Math.min(limit, 10)));
  u.searchParams.set('resources[options][unavailable_products]', 'last');
  const r = await originFetch(u.toString(), { headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error(`search ${r.status}`);
  const data = await r.json();
  return (data?.resources?.results?.products || []).map(p => ({
    '@type': 'Product',
    name: decode(p.title || ''),
    url: ORIGIN + (p.url || '').split('?')[0],
    image: p.image || p.featured_image?.url || undefined,
    brand: p.vendor ? { '@type': 'Brand', name: p.vendor } : undefined,
    category: p.type || undefined,
    offers: { '@type': 'Offer', price: String(p.price || p.price_min || ''), priceCurrency: 'USD', availability: p.available ? 'https://schema.org/InStock' : 'https://schema.org/OutOfStock' },
  }));
}

// ---------- NLWeb ----------
async function handleAsk(req, url) {
  let body = {};
  if (req.method === 'POST') { try { body = await req.json(); } catch { return json({ _meta: { response_type: 'failure', version: NLWEB_VERSION }, error: { code: 'INVALID_QUERY', message: 'Body must be JSON' } }, 400); } }
  else if (req.method === 'GET') body = { query: { text: url.searchParams.get('query') || url.searchParams.get('q') || '' }, prefer: { streaming: url.searchParams.get('streaming') === 'true' } };
  else return json({ _meta: { response_type: 'failure', version: NLWEB_VERSION }, error: { code: 'INVALID_QUERY', message: 'Use POST' } }, 405, undefined, { allow: 'GET, POST' });
  const text = typeof body.query === 'string' ? body.query : body?.query?.text;
  if (!text || !String(text).trim()) return json({ _meta: { response_type: 'failure', version: NLWEB_VERSION }, error: { code: 'INVALID_QUERY', message: 'query.text is required' } });
  const streaming = body?.prefer?.streaming === true || /text\/event-stream/.test(req.headers.get('accept') || '');
  let results;
  try { results = await searchProducts(String(text).slice(0, 200), 10); } catch (e) { return json({ _meta: { response_type: 'failure', version: NLWEB_VERSION }, error: { code: 'INTERNAL_ERROR', message: String(e) } }); }
  const items = results.length ? [{ '@type': 'SearchSummary', text: `${results.length} matching products at ${SHOP}. Free US shipping on every order; free 30-day returns.` }, ...results] : [];
  if (streaming) {
    const enc = new TextEncoder();
    const ev = (name, data) => enc.encode(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
    const chunks = [ev('start', { _meta: { response_type: items.length ? 'answer' : 'failure', version: NLWEB_VERSION, streaming: true } })];
    if (items.length) items.forEach((item, index) => chunks.push(ev('result', { index, item })));
    else chunks.push(ev('error', { _meta: { response_type: 'failure', version: NLWEB_VERSION }, error: { code: 'NO_RESULTS', message: 'No products matched' } }));
    chunks.push(ev('complete', { _meta: { response_type: items.length ? 'answer' : 'failure', version: NLWEB_VERSION, streaming: true } }));
    return new Response(new Blob(chunks), { headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', 'access-control-allow-origin': '*' } });
  }
  if (!items.length) return json({ _meta: { response_type: 'failure', version: NLWEB_VERSION }, error: { code: 'NO_RESULTS', message: 'No products matched' } });
  return json({ _meta: { response_type: 'answer', version: NLWEB_VERSION, response_format: 'conversational_search' }, results: items });
}

// ---------- A2A (JSON-RPC, message/send) ----------
function policyAnswer(text) {
  const t = text.toLowerCase();
  if (/(ship|deliver|express|arriv)/.test(t)) return 'Standard shipping is free on every order to a US address (2–5 business days after shipping); Express costs $9.90 (1–2 business days). Orders ship within 1 business day. We ship to the United States only.';
  if (/(return|refund|exchange)/.test(t)) return 'Returns are free within 30 days of delivery, in any condition, with a prepaid label. Refunds are issued within 5 business days of receiving the return.';
  if (/(contact|email|support|help)/.test(t)) return 'Contact Decor Taste at hello@decortaste.com or https://decortaste.com/pages/contact.';
  return null;
}
async function handleA2A(req) {
  if (req.method === 'GET') return json(agentCard);
  let msg; try { msg = await req.json(); } catch { return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
  const id = msg?.id ?? null;
  if (msg?.method !== 'message/send') return json({ jsonrpc: '2.0', id, error: msg?.method === 'tasks/get' ? { code: -32001, message: 'Task not found' } : { code: -32601, message: 'Method not found' } });
  const text = (msg?.params?.message?.parts || []).filter(p => p.kind === 'text' || p.type === 'text').map(p => p.text).join(' ').trim();
  if (!text) return json({ jsonrpc: '2.0', id, error: { code: -32602, message: 'A text part is required' } });
  const answer = policyAnswer(text);
  const parts = [];
  if (answer) parts.push({ kind: 'text', text: answer });
  else {
    const products = await searchProducts(text, 8).catch(() => []);
    parts.push({ kind: 'text', text: products.length ? products.map(p => `- ${p.name} – $${p.offers.price} – ${p.url}`).join('\n') : 'No matching products found. Try a shorter description.' });
    if (products.length) parts.push({ kind: 'data', data: { products } });
  }
  return json({ jsonrpc: '2.0', id, result: { kind: 'message', messageId: crypto.randomUUID(), role: 'agent', parts, contextId: msg?.params?.message?.contextId || crypto.randomUUID() } });
}

// ---------- store docs MCP server ----------
const DOCS_INSTRUCTIONS = 'Store documentation for Decor Taste (decortaste.com): shipping, returns, FAQ, privacy, terms, pricing and agent access. Start with search_docs to find the right document, then fetch_doc with its id to read it in Markdown. For products, carts and checkout use the shopping MCP server at https://decortaste.com/api/ucp/mcp.';
const DOC_TOOLS = [
  { name: 'search_docs', title: 'Search store docs', description: 'Find Decor Taste store documents (shipping, returns, FAQ, policies, pricing) matching a question. Returns ids, titles, URLs and a one-line summary.', inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'Question or keywords, e.g. "return window"' } }, required: ['query'], additionalProperties: false }, outputSchema: { type: 'object', properties: { results: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, title: { type: 'string' }, url: { type: 'string' }, summary: { type: 'string' } }, required: ['id', 'title', 'url', 'summary'] } } }, required: ['results'] }, annotations: { title: 'Search store docs', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
  { name: 'fetch_doc', title: 'Read a store doc', description: 'Read one Decor Taste store document in Markdown by its id (from search_docs), e.g. "shipping" or "returns".', inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'Document id', enum: DOCS.map(d => d.id) } }, required: ['id'], additionalProperties: false }, annotations: { title: 'Read a store doc', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
];
async function docMarkdown(doc) {
  if (doc.path === '/pricing.md') return pricingMd;
  if (doc.path === '/auth.md') return authMd;
  const r = await markdownFor(new Request(ORIGIN + doc.path + '.md'), new URL(ORIGIN + doc.path + '.md'));
  return r && r.ok ? await r.text() : `# ${doc.title}\n\n${doc.summary}\n\n${ORIGIN}${doc.path}\n`;
}
function searchDocs(query) {
  const words = String(query || '').toLowerCase().split(/\W+/).filter(w => w.length > 2);
  const scored = DOCS.map(d => { const hay = `${d.id} ${d.title} ${d.summary}`.toLowerCase(); return { d, s: words.reduce((a, w) => a + (hay.includes(w) ? 1 : 0), 0) }; });
  const hits = scored.filter(x => x.s > 0).sort((a, b) => b.s - a.s).map(x => x.d);
  return (hits.length ? hits : DOCS).slice(0, 6).map(d => ({ id: d.id, title: d.title, url: ORIGIN + d.path, summary: d.summary }));
}
async function rpc(m) {
  const id = m.id;
  const ok = result => ({ jsonrpc: '2.0', id, result });
  const err = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
  switch (m.method) {
    case 'initialize': {
      const supported = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
      const v = supported.includes(m.params?.protocolVersion) ? m.params.protocolVersion : '2025-06-18';
      return ok({ protocolVersion: v, capabilities: { tools: { listChanged: false }, resources: { listChanged: false }, prompts: { listChanged: false } }, serverInfo: { name: 'decortaste-docs', title: 'Decor Taste Store Docs', version: '1.0.0', websiteUrl: ORIGIN, icons: [{ src: ICON, mimeType: 'image/png' }] }, instructions: DOCS_INSTRUCTIONS });
    }
    case 'ping': return ok({});
    case 'tools/list': return ok({ tools: DOC_TOOLS });
    case 'tools/call': {
      const name = m.params?.name, args = m.params?.arguments || {};
      if (name === 'search_docs') { const results = searchDocs(args.query); return ok({ content: [{ type: 'text', text: results.map(r => `- ${r.title} (id: ${r.id}) – ${r.url}\n  ${r.summary}`).join('\n') }], structuredContent: { results } }); }
      if (name === 'fetch_doc') { const doc = DOCS.find(d => d.id === args.id); if (!doc) return ok({ content: [{ type: 'text', text: `Unknown id. Valid ids: ${DOCS.map(d => d.id).join(', ')}` }], isError: true }); return ok({ content: [{ type: 'text', text: await docMarkdown(doc) }] }); }
      return err(-32602, `Unknown tool: ${name}`);
    }
    case 'resources/list': return ok({ resources: DOCS.map(d => ({ uri: `decortaste://docs/${d.id}`, name: d.id, title: d.title, description: d.summary, mimeType: 'text/markdown' })) });
    case 'resources/templates/list': return ok({ resourceTemplates: [] });
    case 'resources/read': { const docId = String(m.params?.uri || '').replace('decortaste://docs/', ''); const doc = DOCS.find(d => d.id === docId); if (!doc) return err(-32002, 'Resource not found'); return ok({ contents: [{ uri: m.params.uri, mimeType: 'text/markdown', text: await docMarkdown(doc) }] }); }
    case 'prompts/list': return ok({ prompts: [] });
    default: return err(-32601, `Method not found: ${m.method}`);
  }
}
async function handleDocsMcp(req, url) {
  if (url.pathname.endsWith('/server-card')) return json(serverCardDocs);
  if (req.method === 'GET') return new Response('This MCP endpoint accepts POST (Streamable HTTP, JSON responses).', { status: 405, headers: { allow: 'POST', 'content-type': 'text/plain' } });
  if (req.method === 'DELETE') return new Response(null, { status: 405, headers: { allow: 'POST' } });
  if (req.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } });
  let body; try { body = await req.json(); } catch { return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400); }
  const batch = Array.isArray(body) ? body : [body];
  const out = [];
  for (const m of batch) { if (m && m.id !== undefined && m.id !== null) out.push(await rpc(m)); }
  if (!out.length) return new Response(null, { status: 202 });
  return json(Array.isArray(body) ? out : out[0]);
}

// ---------- REST API v1 (read-only, versioned, typed JSON errors, RateLimit headers) ----------
const RL_LIMIT = 120, RL_WINDOW = 60;
const rlBuckets = new Map(); // best-effort, per Worker isolate
function rateLimit(req) {
  const ip = req.headers.get('cf-connecting-ip') || 'anon';
  const now = Math.floor(Date.now() / 1000), win = now - (now % RL_WINDOW);
  let b = rlBuckets.get(ip);
  if (!b || b.win !== win) { b = { win, n: 0 }; rlBuckets.set(ip, b); if (rlBuckets.size > 5000) rlBuckets.clear(); }
  b.n++;
  const reset = win + RL_WINDOW - now;
  return { over: b.n > RL_LIMIT, headers: { 'RateLimit-Policy': `${RL_LIMIT};w=${RL_WINDOW}`, RateLimit: `limit=${RL_LIMIT}, remaining=${Math.max(0, RL_LIMIT - b.n)}, reset=${reset}`, 'X-RateLimit-Limit': String(RL_LIMIT), 'X-RateLimit-Remaining': String(Math.max(0, RL_LIMIT - b.n)), 'X-RateLimit-Reset': String(win + RL_WINDOW) }, reset };
}
const API_HINTS = { invalid_parameter: 'Check the parameter against the OpenAPI spec.', not_found: 'List valid handles with GET /v1/products or /v1/collections.', rate_limited: 'Wait for the number of seconds in Retry-After, then retry.', method_not_allowed: 'This API is read-only: use GET.', upstream_unavailable: 'Retry in a few seconds with backoff.', internal_error: 'Retry later; contact hello@decortaste.com if it persists.' };
const apiError = (status, code, message, rl, extra = {}) => json({ error: { code, message, hint: API_HINTS[code], docs: `${ORIGIN}/docs#errors` } }, status, 'application/json; charset=utf-8', { 'cache-control': 'no-store', 'api-version': '1', ...(rl?.headers || {}), ...extra });
const encCursor = n => btoa(`p:${n}`).replace(/=+$/, '');
const decCursor = c => { try { const m = atob(c).match(/^p:(\d+)$/); return m && +m[1] >= 1 && +m[1] <= 1000 ? +m[1] : null; } catch { return null; } };
function apiProduct(p, full = false) {
  const vs = p.variants || [], v = vs[0] || {};
  const o = { handle: p.handle, title: p.title, url: `${ORIGIN}/products/${p.handle}`, markdown_url: `${ORIGIN}/products/${p.handle}.md`, vendor: p.vendor || undefined, product_type: p.product_type || undefined, tags: Array.isArray(p.tags) ? p.tags : String(p.tags || '').split(',').map(t => t.trim()).filter(Boolean), price: { amount: v.price, currency: 'USD', compare_at: v.compare_at_price || null }, available: vs.some(x => x.available), image: p.images?.[0]?.src || null };
  if (full) { o.variants = vs.map(x => ({ id: x.id, title: x.title, sku: x.sku || null, price: x.price, available: !!x.available })); o.description = decode((p.body_html || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim(); }
  return o;
}
function intParam(url, name, def, min, max) {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === '') return def;
  if (!/^\d+$/.test(raw)) return NaN;
  const n = +raw; return n < min || n > max ? NaN : n;
}
async function handleApi(req, url) {
  const rl = rateLimit(req);
  if (rl.over) return apiError(429, 'rate_limited', `More than ${RL_LIMIT} requests in ${RL_WINDOW} seconds.`, rl, { 'retry-after': String(rl.reset) });
  if (req.method !== 'GET' && req.method !== 'HEAD') return apiError(405, 'method_not_allowed', `${req.method} is not supported.`, rl, { allow: 'GET, HEAD' });
  const p = url.pathname.replace(/\/+$/, '') || '/v1';
  const out = (o, ttl = 300) => json(o, 200, 'application/json; charset=utf-8', { 'cache-control': `public, max-age=${ttl}`, 'api-version': '1', link: `<${ORIGIN}/openapi.json>; rel="service-desc", <${ORIGIN}/docs>; rel="service-doc"`, ...rl.headers });
  try {
    if (p === '/v1' || p === '/v1/health') return out({ status: 'ok', version: '1.0.0', docs: `${ORIGIN}/docs`, openapi: `${ORIGIN}/openapi.json`, endpoints: ['/v1/products', '/v1/products/{handle}', '/v1/collections', '/v1/search'] }, 60);
    if (p === '/v1/products' || p === '/v1/collections') {
      const isP = p === '/v1/products';
      const limit = intParam(url, 'limit', isP ? 25 : 50, 1, 100);
      if (Number.isNaN(limit)) return apiError(400, 'invalid_parameter', 'limit must be an integer from 1 to 100.', rl);
      const c = url.searchParams.get('cursor'); const page = c ? decCursor(c) : 1;
      if (!page) return apiError(400, 'invalid_parameter', 'cursor is not valid; use next_cursor from a previous response.', rl);
      const d = await shopJson(`/${isP ? 'products' : 'collections'}.json?limit=${limit}&page=${page}`, 600);
      const items = (isP ? d.products : d.collections) || [];
      const data = isP ? items.map(x => apiProduct(x)) : items.map(x => ({ handle: x.handle, title: x.title, url: `${ORIGIN}/collections/${x.handle}`, products_count: x.products_count ?? null, image: x.image?.src || null }));
      const more = items.length === limit && page < 1000;
      return out({ data, pagination: { next_cursor: more ? encCursor(page + 1) : null, has_more: more, limit } });
    }
    const m = p.match(/^\/v1\/products\/([a-z0-9][a-z0-9-]*)$/i);
    if (m) {
      const r = await originFetch(`${ORIGIN}/products/${m[1]}.js`, { headers: { accept: 'application/json' } }, 600);
      if (r.status === 404) return apiError(404, 'not_found', `No product with handle "${m[1]}".`, rl);
      if (!r.ok) return apiError(503, 'upstream_unavailable', 'The store did not answer.', rl);
      const prod = await r.json();
      prod.images = (prod.images || []).map(src => ({ src: src.startsWith('//') ? 'https:' + src : src }));
      prod.variants = (prod.variants || []).map(v => ({ ...v, price: (v.price / 100).toFixed(2), compare_at_price: v.compare_at_price ? (v.compare_at_price / 100).toFixed(2) : null }));
      prod.body_html = prod.description;
      prod.product_type = prod.type;
      return out({ data: apiProduct(prod, true) });
    }
    if (p === '/v1/search') {
      const qtext = (url.searchParams.get('q') || '').trim();
      if (!qtext) return apiError(400, 'invalid_parameter', 'q is required.', rl);
      const limit = intParam(url, 'limit', 10, 1, 10);
      if (Number.isNaN(limit)) return apiError(400, 'invalid_parameter', 'limit must be an integer from 1 to 10.', rl);
      const items = await searchProducts(qtext, limit);
      return out({ query: qtext, data: items.map(x => ({ handle: (x.url || '').split('/products/')[1]?.split(/[?#]/)[0], title: x.title || x.name, url: x.url, markdown_url: x.url ? x.url.split(/[?#]/)[0] + '.md' : undefined, price: { amount: x.offers?.price, currency: 'USD', compare_at: null }, available: String(x.offers?.availability || '').endsWith('InStock'), image: x.image || null })) }, 120);
    }
    return apiError(404, 'not_found', `Unknown endpoint ${p}.`, rl);
  } catch (e) {
    console.log(JSON.stringify({ apiError: String(e), path: p }));
    if (/^\d{3} \//.test(e?.message || '') || /search \d{3}/.test(e?.message || '')) return apiError(503, 'upstream_unavailable', 'The store did not answer.', rl);
    return apiError(500, 'internal_error', 'Unexpected error.', rl);
  }
}

// ---------- developer docs page (/docs) ----------
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
function docsHtml() {
  const row = (m, path, d) => `<tr><td><code>${m}</code></td><td><code>${esc(path)}</code></td><td>${esc(d)}</td></tr>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Decor Taste API &amp; agent documentation</title><meta name="description" content="Public, read-only API and agent interfaces for decortaste.com: REST v1, MCP servers, NLWeb, A2A and feeds."><link rel="canonical" href="${ORIGIN}/docs"><link rel="service-desc" type="application/openapi+json" href="/openapi.json"><style>body{font:16px/1.6 system-ui,sans-serif;max-width:860px;margin:2rem auto;padding:0 1rem;color:#222}code,pre{background:#f4f2ee;border-radius:4px}code{padding:.1em .3em}pre{padding:1rem;overflow:auto}table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #ddd;padding:.4rem;text-align:left;vertical-align:top}a{color:#7a4b2a}</style></head><body><main>
<h1>Decor Taste API &amp; agent documentation</h1>
<p>${esc(SHOP)} is a US online store for home decor, lighting and furniture. Everything below is public and free, and the REST API is read-only. The machine-readable spec is <a href="/openapi.json">/openapi.json</a> (OpenAPI 3.1).</p>
<p>On this page: <a href="#quick-start">Quick start</a> · <a href="#auth">Authentication</a> · <a href="#endpoints">REST API v1</a> · <a href="#product-fields">Product fields</a> · <a href="#pagination">Pagination</a> · <a href="#rate-limits">Rate limits</a> · <a href="#errors">Errors</a> · <a href="#mcp">MCP servers</a> · <a href="#agents">Other agent interfaces</a> · <a href="#policies">Store policies</a></p>
<h2 id="quick-start">Quick start</h2>
<ol>
<li>Search the catalog: <code>curl "${ORIGIN}/v1/search?q=floor+lamp&amp;limit=3"</code></li>
<li>Take a <code>handle</code> from the results and read the full product: <code>curl ${ORIGIN}/v1/products/{handle}</code></li>
<li>Send the shopper to the product <code>url</code>, or build a cart with the <a href="#mcp">shopping MCP server</a>. Payment always happens on Shopify checkout.</li>
</ol>
<h2 id="auth">Authentication</h2>
<p>No API key or account is needed. Send plain HTTPS GET requests. Shopper accounts and orders use Shopify customer accounts (OAuth 2.0 with PKCE); see <a href="/auth.md">/auth.md</a>.</p>
<h2 id="endpoints">REST API v1</h2>
<table><tr><th>Method</th><th>Path</th><th>Returns</th></tr>
${row('GET', '/v1/products?limit=25&cursor=…', 'A page of products with price, availability and links')}
${row('GET', '/v1/products/{handle}', 'One product with variants and description')}
${row('GET', '/v1/collections?limit=50&cursor=…', 'A page of collections')}
${row('GET', '/v1/search?q=floor+lamp', 'Up to 10 matching products')}
${row('GET', '/v1/health', 'API status and version')}
</table>
<h3 id="parameters">Query parameters</h3>
<table><tr><th>Parameter</th><th>Used by</th><th>Rules</th></tr>
<tr><td><code>limit</code></td><td>products, collections, search</td><td>Integer. 1–100 for lists (default 25 products, 50 collections); 1–10 for search (default 10).</td></tr>
<tr><td><code>cursor</code></td><td>products, collections</td><td>Opaque value taken from <code>pagination.next_cursor</code>. Leave it out for the first page.</td></tr>
<tr><td><code>q</code></td><td>search</td><td>Required. Plain words that describe the item, for example <code>walnut nightstand</code>.</td></tr>
</table>
<h3 id="example">Example: search</h3>
<pre>curl "https://decortaste.com/v1/search?q=floor+lamp&amp;limit=1"

{
  "query": "floor lamp",
  "data": [{
    "handle": "example-floor-lamp",
    "title": "Example Floor Lamp",
    "url": "https://decortaste.com/products/example-floor-lamp",
    "markdown_url": "https://decortaste.com/products/example-floor-lamp.md",
    "price": { "amount": "55.99", "currency": "USD", "compare_at": null },
    "available": true,
    "image": "https://…"
  }]
}</pre>
<h3 id="example-js">Example: read every page in JavaScript</h3>
<pre>let cursor = "";
while (cursor !== null) {
  const res = await fetch("https://decortaste.com/v1/products?limit=100" + (cursor ? "&amp;cursor=" + cursor : ""));
  if (res.status === 429) { await new Promise(r =&gt; setTimeout(r, 1000 * (Number(res.headers.get("retry-after")) || 60))); continue; }
  if (!res.ok) throw new Error((await res.json()).error.message);
  const { data, pagination } = await res.json();
  for (const product of data) console.log(product.title, product.price.amount);
  cursor = pagination.next_cursor; // null on the last page
}</pre>
<h3 id="product-fields">Product fields</h3>
<table><tr><th>Field</th><th>Meaning</th></tr>
<tr><td><code>handle</code></td><td>Product identifier, used in the product URL and in <code>/v1/products/{handle}</code>.</td></tr>
<tr><td><code>title</code>, <code>vendor</code>, <code>product_type</code>, <code>tags</code></td><td>Product name, brand and classification. An empty vendor or product_type is left out; tags is an empty list when there are none. Of these four, search results include only the title.</td></tr>
<tr><td><code>url</code>, <code>markdown_url</code></td><td>The product page for shoppers, and the same page as Markdown for agents.</td></tr>
<tr><td><code>price</code></td><td><code>amount</code> is a decimal string in US dollars for the first variant (search shows the price from store search). <code>compare_at</code> is the earlier price, or null; it is always null in search results, so read the single product for it.</td></tr>
<tr><td><code>available</code></td><td>True when at least one variant can be bought.</td></tr>
<tr><td><code>image</code></td><td>Address of the main product image, or null.</td></tr>
<tr><td><code>variants</code>, <code>description</code></td><td>Only in the single-product response: each variant has <code>id</code>, <code>title</code>, <code>sku</code>, <code>price</code> and <code>available</code>.</td></tr>
</table>
<p>Responses can be up to about 15 minutes old, so confirm price and stock on the product page or in the cart before purchase.</p>
<h3 id="pagination">Pagination</h3>
<p>List endpoints return <code>{"data": [...], "pagination": {"next_cursor": "…", "has_more": true, "limit": 25}}</code>. Pass <code>next_cursor</code> as <code>cursor</code> to get the next page; stop when <code>has_more</code> is false.</p>
<h3 id="versioning">Versioning</h3>
<p>The major version is in the path (<code>/v1</code>) and every response carries <code>API-Version: 1</code>. Breaking changes ship as <code>/v2</code>; <code>/v1</code> stays available for at least 12 months after a new version is announced here. Additive changes (new fields) can appear in v1 at any time.</p>
<h3 id="deprecation">Deprecation and sunset policy</h3>
<p>Before an endpoint is removed, it is marked <code>deprecated</code> in the OpenAPI spec and announced here, and its responses carry a <code>Deprecation</code> header (RFC 9745) and a <code>Sunset</code> header (RFC 8594) with the removal date, at least 12 months ahead. Nothing in v1 is deprecated today.</p>
<h3 id="rate-limits">Rate limits</h3>
<p>About 120 requests per minute per client IP, enforced best-effort at each edge location. Every response has <code>RateLimit-Policy: 120;w=60</code> and <code>RateLimit: limit=120, remaining=…, reset=…</code>. Over the limit you get HTTP 429 with <code>Retry-After</code>.</p>
<h3 id="errors">Errors</h3>
<p>Every error is JSON with the same shape: <code>{"error": {"code": "not_found", "message": "…", "hint": "…", "docs": "…"}}</code>. Branch on <code>code</code>; the message text can change.</p>
<table><tr><th>Code</th><th>HTTP</th><th>What to do</th></tr>
<tr><td><code>invalid_parameter</code></td><td>400</td><td>Fix the parameter named in the message. Do not retry unchanged.</td></tr>
<tr><td><code>not_found</code></td><td>404</td><td>The handle or path does not exist. Search again for the product.</td></tr>
<tr><td><code>method_not_allowed</code></td><td>405</td><td>The API is read-only: use GET.</td></tr>
<tr><td><code>rate_limited</code></td><td>429</td><td>Wait for the seconds in <code>Retry-After</code>, then retry.</td></tr>
<tr><td><code>internal_error</code></td><td>500</td><td>Retry later; email us if it continues.</td></tr>
<tr><td><code>upstream_unavailable</code></td><td>503</td><td>The store did not answer. Retry with backoff.</td></tr>
</table>
<h2 id="mcp">MCP servers</h2>
<p>Two public servers use Streamable HTTP and need no credentials. The shopping server searches the catalog, reads products, and creates carts and checkouts. The docs server answers questions about shipping, returns and policies with <code>search_docs</code> and <code>fetch_doc</code>.</p>
<pre>{
  "mcpServers": {
    "decortaste": { "type": "http", "url": "${MCP_SHOP}" },
    "decortaste-docs": { "type": "http", "url": "${MCP_DOCS}" }
  }
}</pre>
<h2 id="agents">Agent interfaces</h2>
<ul>
<li>Shopping MCP server (catalog, cart, checkout): <code>${MCP_SHOP}</code></li>
<li>Store docs MCP server (shipping, returns, policies): <code>${MCP_DOCS}</code></li>
<li>NLWeb natural-language search: <code>POST ${ORIGIN}/ask</code> with <code>{"query":{"text":"…"}}</code></li>
<li>A2A agent: <a href="/.well-known/agent-card.json">agent card</a>, endpoint <code>${ORIGIN}/a2a</code></li>
<li>Discovery: <a href="/.well-known/ard.json">ARD catalog</a>, <a href="/.well-known/api-catalog">API catalog</a>, <a href="/.well-known/agent-skills/index.json">Agent Skills index</a>, <a href="/llms.txt">llms.txt</a></li>
<li>Markdown: add <code>.md</code> to any page URL, or send <code>Accept: text/markdown</code></li>
<li>Feeds: <a href="/schemamap.xml">Schema Feeds</a> (schema.org JSON Lines)</li>
<li>Source and agent kit: <a href="${GITHUB}">${GITHUB}</a></li>
</ul>
<h2 id="policies">Store policies agents should know</h2>
<ul>
<li>Decor Taste ships to the United States only, and prices are in US dollars.</li>
<li>Standard shipping is free on every order: orders ship within 1 business day and arrive 2–5 business days after shipping. Express is $9.90 and takes 1–2 business days.</li>
<li>Returns are free within 30 days of delivery, in any condition. Refunds are issued within 5 business days of receiving the return.</li>
</ul>
<h2 id="contact">Contact</h2><p>hello@decortaste.com · Operated by KOL DEALS LTD, Nicosia, Cyprus.</p>
</main></body></html>`;
}
// Markdown twin of docsHtml(), for /docs.md and agents that ask /docs for Markdown.
function docsMd() {
  const pres = [];
  let h = docsHtml().split('<main>')[1].split('</main>')[0];
  h = h.replace(/<pre>([\s\S]*?)<\/pre>/g, (_, c) => `\n@@PRE${pres.push(c) - 1}@@\n`);
  h = h.replace(/<tr>([\s\S]*?)<\/tr>/g, (_, row) => {
    const cells = [...row.matchAll(/<t[dh]>([\s\S]*?)<\/t[dh]>/g)].map(x => x[1].trim());
    return `| ${cells.join(' | ')} |` + (row.includes('<th>') ? `\n|${' --- |'.repeat(cells.length)}` : '');
  });
  h = h.replace(/<h([1-3])[^>]*>([\s\S]*?)<\/h\1>/g, (_, n, t) => `\n${'#'.repeat(+n)} ${t}\n`)
    .replace(/<a href="([^"]+)">([\s\S]*?)<\/a>/g, (_, u, t) => `[${t}](${u.startsWith('http') ? u : ORIGIN + (u.startsWith('#') ? '/docs' : '') + u})`)
    .replace(/<\/?code>/g, '`').replace(/<ol>([\s\S]*?)<\/ol>/g, (_, b) => { let i = 0; return b.replace(/<li>/g, () => `${++i}. `); }).replace(/<li>/g, '- ').replace(/<\/p>/g, '\n').replace(/<[^>]+>/g, '');
  h = decode(h).replace(/@@PRE(\d+)@@/g, (_, i) => '```\n' + decode(pres[+i]) + '\n```');
  return `${h.replace(/\n{3,}/g, '\n\n').trim()}\n\n${WHEN_TO_USE}\n`;
}
const WHEN_TO_USE = `## When to use Decor Taste
Use this store when a user:
- wants to buy home decor, lamps and lighting, furniture, rugs, wall art, kitchen & dining, outdoor or pet products delivered to a United States address;
- wants budget-to-mid-priced items with free US shipping and free 30-day returns;
- asks about a Decor Taste order, shipping cost, delivery time or returns.
Do not use it for shipping outside the US, custom or made-to-order furniture, or trade/wholesale pricing.

How to call it: search with GET ${ORIGIN}/v1/search?q=... or the shopping MCP server ${MCP_SHOP} (search_catalog); read a product with GET ${ORIGIN}/v1/products/{handle} or its .md URL; answer policy questions with the docs MCP server ${MCP_DOCS}; build the cart with the shopping MCP server and let the shopper pay on Shopify checkout. API docs: ${ORIGIN}/docs`;

// ---------- feeds and llms indexes ----------
async function shopJson(path, ttl = 3600) { const r = await originFetch(ORIGIN + path, { headers: { accept: 'application/json' } }, ttl); if (!r.ok) throw new Error(`${r.status} ${path}`); return r.json(); }
async function allCollections() {
  const out = [];
  for (let p = 1; p <= 4; p++) { const d = await shopJson(`/collections.json?limit=250&page=${p}`); if (!d.collections?.length) break; out.push(...d.collections); if (d.collections.length < 250) break; }
  return out;
}
async function productPages() {
  const r = await originFetch(`${ORIGIN}/collections/all?view=md`, { headers: { accept: 'text/html' } }, 3600);
  const m = (await r.text()).match(/\((\d+) total/);
  return Math.max(1, Math.ceil((m ? +m[1] : 250) / 250));
}
async function handleFeeds(url) {
  if (url.pathname === '/feeds/collections.jsonl') {
    const cols = await allCollections();
    const lines = cols.map(c => JSON.stringify({ '@context': 'https://schema.org', '@type': 'CollectionPage', name: c.title, url: `${ORIGIN}/collections/${c.handle}`, description: (c.description || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() || undefined, image: c.image?.src, isPartOf: { '@type': 'WebSite', name: SHOP, url: ORIGIN } }));
    return txt(lines.join('\n') + '\n', 'application/jsonl; charset=utf-8');
  }
  const m = url.pathname.match(/^\/feeds\/products-(\d+)\.jsonl$/);
  if (m) {
    const page = +m[1];
    if (page < 1 || page > 100) return txt('not found\n', 'text/plain', 404);
    const d = await shopJson(`/products.json?limit=250&page=${page}`);
    const lines = (d.products || []).map(p => { const v = p.variants?.[0] || {}; return JSON.stringify({ '@context': 'https://schema.org', '@type': 'Product', name: p.title, url: `${ORIGIN}/products/${p.handle}`, sku: v.sku || undefined, brand: p.vendor ? { '@type': 'Brand', name: p.vendor } : undefined, category: p.product_type || undefined, image: p.images?.[0]?.src, offers: { '@type': 'Offer', price: v.price, priceCurrency: 'USD', availability: (p.variants || []).some(x => x.available) ? 'https://schema.org/InStock' : 'https://schema.org/OutOfStock', url: `${ORIGIN}/products/${p.handle}` } }); });
    return txt(lines.join('\n') + (lines.length ? '\n' : ''), 'application/jsonl; charset=utf-8');
  }
  return null;
}
async function schemamap() {
  const pages = await productPages();
  const entry = (loc, type) => `  <url>\n    <loc>${loc}</loc>\n    <sf:contentType>${type}</sf:contentType>\n  </url>`;
  const urls = [entry(`${ORIGIN}/feeds/collections.jsonl`, 'structuredData/schema.org')];
  for (let i = 1; i <= pages; i++) urls.push(entry(`${ORIGIN}/feeds/products-${i}.jsonl`, 'structuredData/schema.org'));
  return txt(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:sf="http://schema.org/schemas/schemafeed/0.1">\n${urls.join('\n')}\n</urlset>\n`, 'application/xml; charset=utf-8');
}
async function collectionsLlms() {
  const cols = await allCollections();
  return md(`# ${SHOP} – collections\n\n> Every product collection at ${ORIGIN}. Each page also has a Markdown version: add \`.md\` to the URL.\n\n## Collections\n${cols.map(c => `- [${c.title}](${ORIGIN}/collections/${c.handle}): ${c.products_count ?? ''}${c.products_count != null ? ' products' : ''}`).join('\n')}\n\n${STORE_FACTS}\n`, 200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=3600' });
}
function pagesLlms() {
  return md(`# ${SHOP} – store information\n\n> Policies and help pages for ${ORIGIN}.\n\n## Pages\n${DOCS.map(d => `- [${d.title}](${ORIGIN}${d.path}): ${d.summary}`).join('\n')}\n\n${STORE_FACTS}\n`, 200, { 'content-type': 'text/plain; charset=utf-8' });
}
function agentsLlms() {
  return `# ${SHOP} – agent integrations\n\n> Machine interfaces for ${ORIGIN}. All are free and need no credentials.\n\n${WHEN_TO_USE}\n\n## Interfaces\n- [Shopping MCP server](${MCP_SHOP}/server-card): ${MCP_SHOP} – catalog search, cart, checkout\n- [Store docs MCP server](${MCP_DOCS}/server-card): ${MCP_DOCS} – shipping, returns, policies\n- [REST API v1 docs](${ORIGIN}/docs): GET ${ORIGIN}/v1/products, /v1/search – spec ${ORIGIN}/openapi.json\n- [NLWeb /ask](${ORIGIN}/openapi.json): POST ${ORIGIN}/ask\n- [A2A agent card](${ORIGIN}/.well-known/agent-card.json): ${ORIGIN}/a2a\n- [Agent resource catalog (ARD)](${ORIGIN}/.well-known/ard.json)\n- [API catalog (RFC 9727)](${ORIGIN}/.well-known/api-catalog)\n- [Authentication](${ORIGIN}/auth.md) · [Pricing](${ORIGIN}/pricing.md)\n- [Schema Feeds](${ORIGIN}/schemamap.xml)\n- [Agent kit on GitHub: AGENTS.md, skill, plugin](${GITHUB})\n`;
}
async function rootLlms() {
  const r = await originFetch(`${ORIGIN}/llms.txt`, { headers: { accept: 'text/plain' } }, 3600);
  if (!r.ok) return fetch(`${ORIGIN}/llms.txt`);
  const base = (await r.text()).trimEnd();
  const extra = `\n\n${WHEN_TO_USE}\n\n## Section indexes\n- [Collections](${ORIGIN}/collections/llms.txt): every product collection\n- [Store information](${ORIGIN}/pages/llms.txt): shipping, returns, FAQ, policies\n- [Agent integrations](${ORIGIN}/agents/llms.txt): MCP servers, NLWeb, A2A, feeds\n\n## Markdown\n- Add \`.md\` to any page URL (home: ${ORIGIN}/index.md) or send \`Accept: text/markdown\`.\n`;
  return new Response(base + extra, { headers: { 'content-type': 'text/markdown; charset=utf-8', 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=600' } });
}
async function robots() {
  const r = await originFetch(`${ORIGIN}/robots.txt`, { headers: { accept: 'text/plain' } }, 3600);
  const base = r.ok ? (await r.text()).trimEnd() : '';
  // Only extend a real robots.txt; otherwise hand the original through untouched.
  if (!/^(#|user-agent)/im.test(base) || /<html/i.test(base)) return fetch(`${ORIGIN}/robots.txt`);
  return txt(`${base}\n\n# Schema Feeds\nschemamap: ${ORIGIN}/schemamap.xml\n`);
}

// ---------- router ----------
async function route(req, url) {
  const p = url.pathname;
  if (req.method === 'OPTIONS' && /^\/(ask|a2a|mcp\/docs|v1)/.test(p)) return new Response(null, { status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'content-type, accept, mcp-protocol-version, mcp-session-id' } });
  switch (p) {
    case '/.well-known/ard.json': return json(ard);
    case '/.well-known/ai-catalog.json': return json(aiCatalog);
    case '/.well-known/mcp.json': return json(mcpJson);
    case '/.well-known/mcp/server-card.json': return json(serverCardShop);
    case '/.well-known/agent-card.json': case '/.well-known/agent.json': return json(agentCard);
    case '/.well-known/api-catalog': return json(apiCatalog, 200, 'application/linkset+json; profile="https://www.rfc-editor.org/info/rfc9727"');
    case '/.well-known/http-message-signatures-directory': return json({ keys: [{ ...WBA_KEY, nbf: WBA_NBF, exp: WBA_EXP }] }, 200, 'application/http-message-signatures-directory+json');
    case '/api/ucp/mcp/server-card': return req.method === 'GET' ? json(serverCardShop) : null;
    case '/auth.md': return md(authMd, 200, { 'cache-control': 'public, max-age=300' });
    case '/pricing.md': return md(pricingMd, 200, { 'cache-control': 'public, max-age=300' });
    case '/openapi.json': return json(openapi);
    case '/docs': case '/docs/': case '/developers': if (wantsMarkdown(req, url)) return md(docsMd(), 200, { vary: 'Accept, User-Agent', 'cache-control': 'public, max-age=600', link: `<${ORIGIN}/openapi.json>; rel="service-desc"` }); return new Response(docsHtml(), { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=600', vary: 'Accept, User-Agent', link: `<${ORIGIN}/openapi.json>; rel="service-desc"` } });
    case '/docs.md': return md(docsMd(), 200, { 'cache-control': 'public, max-age=600', link: `<${ORIGIN}/openapi.json>; rel="service-desc"` });
    case '/.well-known/did.json': return json(didDoc, 200, 'application/did+json');
    case '/.well-known/agent-skills/index.json': case '/.well-known/agent-skills': return json(skillsIndex);
    case '/.well-known/agent-skills/shop-decortaste/SKILL.md': return md(skillMd);
    case '/agent-instructions.md': return md(`# Agent instructions – ${SHOP}\n\n${WHEN_TO_USE}\n\n${STORE_FACTS}\n`);
    case '/schemamap.xml': return schemamap();
    case '/robots.txt': return robots();
    case '/llms.txt': return rootLlms();
    case '/collections/llms.txt': return collectionsLlms();
    case '/pages/llms.txt': return pagesLlms();
    case '/agents/llms.txt': return md(agentsLlms(), 200, { 'content-type': 'text/plain; charset=utf-8' });
    case '/ask': return handleAsk(req, url);
    case '/a2a': return handleA2A(req);
  }
  if (p === '/mcp/docs' || p === '/mcp/docs/server-card') return handleDocsMcp(req, url);
  if (p.startsWith('/feeds/')) return handleFeeds(url);
  if (p === '/v1' || p.startsWith('/v1/')) return handleApi(req, url);
  return null;
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    // When testing on workers.dev, act as if the request came to the store host.
    if (url.hostname !== HOST && url.hostname !== `www.${HOST}`) { url.hostname = HOST; url.protocol = 'https:'; url.port = ''; req = new Request(url.toString(), req); }
    const p = url.pathname;
    try {
      if (NEVER.test(p) && p !== '/api/ucp/mcp/server-card') return fetch(req);
      const special = await route(req, url);
      if (special) return special;
      if ((req.method === 'GET' || req.method === 'HEAD') && wantsMarkdown(req, url)) {
        const r = await markdownFor(req, url);
        if (r) return r;
        if (p.endsWith('.md')) return notFoundMd(p);
      }
    } catch (e) {
      console.log(JSON.stringify({ error: String(e), path: p }));
      if (p.startsWith('/.well-known/') || p.startsWith('/feeds/') || p === '/ask' || p.startsWith('/mcp/') || p === '/a2a') return json({ error: 'temporary error' }, 503, undefined, { 'cache-control': 'no-store' });
    }
    const resp = await fetch(req);
    // Markdown 404 for agents
    if (resp.status === 404 && (req.method === 'GET') && /text\/markdown/i.test(req.headers.get('accept') || '')) return notFoundMd(p);
    // Advertise the Markdown twin on HTML pages
    const ct = resp.headers.get('content-type') || '';
    if (req.method === 'GET' && ct.includes('text/html') && MD_ROUTE.test(p) && resp.status === 200) {
      const h = new Headers(resp.headers);
      const mdUrl = ORIGIN + (p === '/' ? '/index.md' : p + '.md');
      h.append('link', `<${mdUrl}>; rel="alternate"; type="text/markdown"`);
      const vary = h.get('vary'); h.set('vary', vary ? (/accept(,|$)/i.test(vary) ? vary : vary + ', Accept') : 'Accept');
      if (p === '/') {
        h.append('link', `<${ORIGIN}/docs>; rel="service-doc", <${ORIGIN}/.well-known/api-catalog>; rel="api-catalog"`);
        let done = false;
        const rw = new HTMLRewriter().on('body', { element(e) { if (!done) { done = true; e.append('<p class="dt-dev-link" style="text-align:center;font-size:12px;margin:8px 0"><a href="/docs">API &amp; agent docs</a></p>', { html: true }); } } });
        return rw.transform(new Response(resp.body, { status: resp.status, statusText: resp.statusText, headers: h }));
      }
      return new Response(resp.body, { status: resp.status, statusText: resp.statusText, headers: h });
    }
    return resp;
  },
};
