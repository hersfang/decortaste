// Decor Taste – IndexNow auto-submit (Cloudflare Worker, cron at minutes 23 and 37)
// Asks the Shopify Admin API which products and collections changed since the last
// finished window, and submits their URLs to IndexNow. The storefront is never fetched,
// so Shopify's storefront bot protection does not apply.
//
// A window is worked through in pages. If it does not finish in one run (first catch-up,
// bulk edits), the position is kept in KV and the next run continues from there, so every
// run stays inside the free plan's limits (50 subrequests, 10 ms CPU).
//
// Bindings needed: KV namespace -> STATE
// Variables:       SHOP                  e.g. example.myshopify.com
// Secrets:         SHOPIFY_CLIENT_ID, SHOPIFY_CLIENT_SECRET
//                  (Dev Dashboard app installed on the store, scope read_products only)

const HOST = 'decortaste.com';
const KEY = 'ead3f2cedd653927139296b9fc116239';
const KEY_LOCATION = `https://${HOST}/${KEY}.txt`;
const API_VERSION = '2026-10';
const LAG_MINUTES = 10;          // leave the newest changes for the next run, so pages are live
const FIRST_RUN_MINUTES = 60;    // window for the very first run (no state yet)
const PAGE_SIZE = 250;
const PAGES_PER_RUN = 10;        // at most 2,500 items a run
const MAX_FAILS = 3;             // after this many failures in a row, recover (see run)

const QUERIES = {
  products: `query($q:String!,$n:Int!,$after:String){ list:products(first:$n,after:$after,sortKey:UPDATED_AT,query:$q){ nodes{ url:onlineStoreUrl } pageInfo{ hasNextPage endCursor } } }`,
  collections: `query($q:String!,$n:Int!,$after:String){ list:collections(first:$n,after:$after,sortKey:UPDATED_AT,query:$q){ nodes{ handle } pageInfo{ hasNextPage endCursor } } }`,
};
const FILTERS = {
  products: "status:active AND published_status:published",
  collections: "published_status:published",
};

async function getToken(env) {
  for (const name of ['SHOP', 'SHOPIFY_CLIENT_ID', 'SHOPIFY_CLIENT_SECRET']) {
    if (!env[name]) throw new Error(`missing ${name}`);
  }
  const r = await fetch(`https://${env.SHOP}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: env.SHOPIFY_CLIENT_ID, client_secret: env.SHOPIFY_CLIENT_SECRET }),
  });
  if (!r.ok) {
    await r.body?.cancel();
    throw new Error(`token request answered ${r.status}`);
  }
  const { access_token: token } = await r.json();
  if (!token) throw new Error('token response without access_token');
  return token;
}

async function fetchPage(env, token, kind, from, to, after) {
  const q = `${FILTERS[kind]} AND updated_at:>='${new Date(from).toISOString()}' AND updated_at:<'${new Date(to).toISOString()}'`;
  const r = await fetch(`https://${env.SHOP}/admin/api/${API_VERSION}/graphql.json`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': token },
    body: JSON.stringify({ query: QUERIES[kind], variables: { q, n: PAGE_SIZE, after } }),
  });
  if (!r.ok) {
    await r.body?.cancel();
    throw new Error(`Admin API answered ${r.status} for ${kind}`);
  }
  const body = await r.json();
  if (body.errors) throw new Error(`Admin API error for ${kind}: ${JSON.stringify(body.errors).slice(0, 300)}`);
  // A filter Shopify does not understand is ignored with a warning: stop instead of submitting everything.
  const warnings = (body.extensions?.search || []).flatMap(s => s.warnings || []);
  if (warnings.length) throw new Error(`Admin API search warning for ${kind}: ${JSON.stringify(warnings).slice(0, 300)}`);
  const { nodes, pageInfo } = body.data.list;
  const urls = nodes.map(n => (kind === 'products' ? n.url : `https://${HOST}/collections/${n.handle}`)).filter(Boolean);
  return { urls, next: pageInfo.hasNextPage ? pageInfo.endCursor : null };
}

async function submit(urls) {
  const r = await fetch('https://api.indexnow.org/indexnow', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ host: HOST, key: KEY, keyLocation: KEY_LOCATION, urlList: urls }),
  });
  const text = (await r.text()).slice(0, 200);
  if (r.status !== 200 && r.status !== 202) {
    const e = new Error(`IndexNow answered ${r.status}: ${text}`);
    e.rejected = r.status === 400 || r.status === 422; // these URLs will never be accepted
    throw e;
  }
}

async function readJob(env) {
  try {
    const job = JSON.parse((await env.STATE.get('job')) || 'null');
    return job && QUERIES[job.kind] && job.from < job.to ? job : null;
  } catch {
    return null; // unreadable: start again from last_to
  }
}

async function run(env, now) {
  // job = the window being worked on: { from, to, kind, after, fails }
  let job = await readJob(env);
  if (!job) {
    const to = now - LAG_MINUTES * 60000;
    const from = Number(await env.STATE.get('last_to')) || to - FIRST_RUN_MINUTES * 60000;
    if (to <= from) return;
    job = { from, to, kind: 'products', after: null };
  }
  const summary = { from: new Date(job.from).toISOString(), to: new Date(job.to).toISOString(), submitted: 0, finished: false };
  let next = job;
  try {
    const token = await getToken(env);
    const urls = [];
    for (let page = 0; page < PAGES_PER_RUN && next; page++) {
      const res = await fetchPage(env, token, next.kind, next.from, next.to, next.after);
      urls.push(...res.urls);
      if (res.next) next = { ...next, after: res.next };
      else if (next.kind === 'products') next = { ...next, kind: 'collections', after: null };
      else next = null;
    }
    try {
      if (urls.length) await submit(urls);
      summary.submitted = urls.length;
    } catch (e) {
      // IndexNow keeps refusing this batch: report it and move on, or nothing after it is ever sent.
      if (!e.rejected || (job.fails || 0) + 1 < MAX_FAILS) throw e;
      summary.skipped = urls.length;
      summary.error = String(e);
    }
    summary.sample = urls.slice(0, 5);
    // Save the position only after IndexNow accepted the URLs; a failed run repeats its pages.
    if (next) {
      await env.STATE.put('job', JSON.stringify({ ...next, fails: 0 }));
    } else {
      await env.STATE.put('last_to', String(job.to));
      await env.STATE.delete('job');
      summary.finished = true;
    }
  } catch (e) {
    summary.error = String(e);
    // Keep the position. After MAX_FAILS page errors in a row the saved cursor may be bad: redo the window from its start.
    const fails = (job.fails || 0) + 1;
    const badCursor = job.after && fails >= MAX_FAILS && /^Error: Admin API error/.test(summary.error);
    await env.STATE.put('job', JSON.stringify(badCursor ? { ...job, kind: 'products', after: null, fails: 0 } : { ...job, fails }));
  }
  summary.at = new Date().toISOString();
  await env.STATE.put('last_run', JSON.stringify(summary));
  console.log(JSON.stringify(summary));
}

export default {
  async scheduled(event, env) {
    await run(env, event.scheduledTime);
  },
  // Read-only status. Nothing can be triggered from the web.
  async fetch(request, env) {
    if (new URL(request.url).pathname !== '/status') return new Response('Not found', { status: 404 });
    const status = {
      last_to: new Date(Number(await env.STATE.get('last_to')) || 0).toISOString(),
      in_progress: Boolean(await env.STATE.get('job')),
      last_run: JSON.parse((await env.STATE.get('last_run')) || 'null'),
    };
    return new Response(JSON.stringify(status, null, 2), { headers: { 'content-type': 'application/json' } });
  },
};
