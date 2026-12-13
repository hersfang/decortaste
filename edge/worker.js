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
const ard = {
  '@context': 'https://agenticresourcediscovery.org/context/v1',
  version: '1.0',
  publisher: { name: SHOP, url: ORIGIN, legalName: 'KOL DEALS LTD', contact: 'hello@decortaste.com' },
  updatedAt: '2026-12-13T00:00:00Z',
  entries: ardEntries,
};
const aiCatalog = {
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
    { anchor: `${ORIGIN}/ask`, 'service-desc': [{ href: `${ORIGIN}/openapi.json`, type: 'application/openapi+json' }], 'service-doc': [{ href: `${ORIGIN}/auth.md`, type: 'text/markdown' }, { href: GITHUB, type: 'text/html' }], status: [{ href: `${ORIGIN}/`, type: 'text/html' }] },
    { anchor: MCP_SHOP, 'service-desc': [{ href: `${MCP_SHOP}/server-card`, type: 'application/json' }], 'service-doc': [{ href: `${ORIGIN}/auth.md`, type: 'text/markdown' }] },
    { anchor: MCP_DOCS, 'service-desc': [{ href: `${MCP_DOCS}/server-card`, type: 'application/json' }], 'service-doc': [{ href: `${ORIGIN}/auth.md`, type: 'text/markdown' }] },
    { anchor: `${ORIGIN}/a2a`, 'service-desc': [{ href: `${ORIGIN}/.well-known/agent-card.json`, type: 'application/json' }] },
  ],
};
const openapi = {
  openapi: '3.1.0',
  info: { title: 'Decor Taste agent API', version: '1.0.0', description: 'Natural-language product search (NLWeb) and product feeds for decortaste.com. No authentication required.', contact: { email: 'hello@decortaste.com', url: ORIGIN } },
  servers: [{ url: ORIGIN }],
  paths: {
    '/ask': {
      post: {
        summary: 'NLWeb natural-language search', operationId: 'ask',
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['query'], properties: { query: { type: 'object', required: ['text'], properties: { text: { type: 'string', description: 'What the shopper is looking for' } } }, prefer: { type: 'object', properties: { streaming: { type: 'boolean' } } }, meta: { type: 'object', properties: { version: { type: 'string' } } } } } } } },
        responses: { 200: { description: 'NLWeb answer or failure', content: { 'application/json': { schema: { type: 'object' } }, 'text/event-stream': { schema: { type: 'string' } } } } },
      },
    },
    '/feeds/collections.jsonl': { get: { summary: 'All collections as schema.org JSON Lines', operationId: 'collectionsFeed', responses: { 200: { description: 'JSON Lines', content: { 'application/jsonl': { schema: { type: 'string' } } } } } } },
    '/feeds/products-{page}.jsonl': { get: { summary: 'Products as schema.org JSON Lines, 250 per page', operationId: 'productsFeed', parameters: [{ name: 'page', in: 'path', required: true, schema: { type: 'integer', minimum: 1 } }], responses: { 200: { description: 'JSON Lines', content: { 'application/jsonl': { schema: { type: 'string' } } } } } } },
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
  return `# ${SHOP} – agent integrations\n\n> Machine interfaces for ${ORIGIN}. All are free and need no credentials.\n\n## Interfaces\n- [Shopping MCP server](${MCP_SHOP}/server-card): ${MCP_SHOP} – catalog search, cart, checkout\n- [Store docs MCP server](${MCP_DOCS}/server-card): ${MCP_DOCS} – shipping, returns, policies\n- [NLWeb /ask](${ORIGIN}/openapi.json): POST ${ORIGIN}/ask\n- [A2A agent card](${ORIGIN}/.well-known/agent-card.json): ${ORIGIN}/a2a\n- [Agent resource catalog (ARD)](${ORIGIN}/.well-known/ard.json)\n- [API catalog (RFC 9727)](${ORIGIN}/.well-known/api-catalog)\n- [Authentication](${ORIGIN}/auth.md) · [Pricing](${ORIGIN}/pricing.md)\n- [Schema Feeds](${ORIGIN}/schemamap.xml)\n- [Agent kit on GitHub: AGENTS.md, skill, plugin](${GITHUB})\n`;
}
async function rootLlms() {
  const r = await originFetch(`${ORIGIN}/llms.txt`, { headers: { accept: 'text/plain' } }, 3600);
  if (!r.ok) return fetch(`${ORIGIN}/llms.txt`);
  const base = (await r.text()).trimEnd();
  const extra = `\n\n## Section indexes\n- [Collections](${ORIGIN}/collections/llms.txt): every product collection\n- [Store information](${ORIGIN}/pages/llms.txt): shipping, returns, FAQ, policies\n- [Agent integrations](${ORIGIN}/agents/llms.txt): MCP servers, NLWeb, A2A, feeds\n\n## Markdown\n- Add \`.md\` to any page URL (home: ${ORIGIN}/index.md) or send \`Accept: text/markdown\`.\n`;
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
  if (req.method === 'OPTIONS' && /^\/(ask|a2a|mcp\/docs)/.test(p)) return new Response(null, { status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'content-type, accept, mcp-protocol-version, mcp-session-id' } });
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
    case '/schemamap.xml': return schemamap();
    case '/robots.txt': return robots();
    case '/llms.txt': return rootLlms();
    case '/collections/llms.txt': return collectionsLlms();
    case '/pages/llms.txt': return pagesLlms();
    case '/agents/llms.txt': return md(agentsLlms(), 200, { 'content-type': 'text/plain; charset=utf-8' });
    case '/__edge/diag': {
      const paths = ['/robots.txt', '/llms.txt', '/collections.json?limit=1', '/products.json?limit=1', '/pages/about-us', '/search/suggest.json?q=lamp'];
      const res = {};
      for (const pa of paths) { const r = await originFetch(ORIGIN + pa); res[pa] = r.status + ' ' + (r.headers.get('content-type') || ''); }
      return json(res, 200, undefined, { 'cache-control': 'no-store' });
    }
    case '/ask': return handleAsk(req, url);
    case '/a2a': return handleA2A(req);
  }
  if (p === '/mcp/docs' || p === '/mcp/docs/server-card') return handleDocsMcp(req, url);
  if (p.startsWith('/feeds/')) return handleFeeds(url);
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
      if (p.startsWith('/.well-known/') || p.startsWith('/feeds/') || p === '/ask' || p.startsWith('/mcp/') || p === '/a2a') return json({ error: 'temporary error' }, 503);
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
      return new Response(resp.body, { status: resp.status, statusText: resp.statusText, headers: h });
    }
    return resp;
  },
};
