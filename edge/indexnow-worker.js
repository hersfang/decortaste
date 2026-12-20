// Decor Taste – IndexNow auto-submit (Cloudflare Worker, hourly cron at minute 23,
// away from the top of the hour, when Shopify tends to answer shared Cloudflare IPs with 429)
// Each run submits every sitemap URL whose <lastmod> changed since the last
// successful run (kept in KV), so a failed or skipped hour is caught up next time.
// Each child sitemap is scanned in its own invocation (service binding SELF),
// so every invocation stays well under the free plan's 10 ms CPU limit.
//
// Bindings needed: KV namespace  -> STATE
//                  Service (self) -> SELF  (points at this Worker)

const HOST = 'decortaste.com';
const KEY = 'ead3f2cedd653927139296b9fc116239';
const KEY_LOCATION = `https://${HOST}/${KEY}.txt`;
const LAG_MINUTES = 60;          // only send changes older than this, so Shopify's sitemap has caught up
const FIRST_RUN_MINUTES = 60;    // window for the very first run (no state yet)
const MAX_CATCHUP_DAYS = 14;     // never look further back than this
const RETRY_WAITS = [5, 15, 40]; // seconds between attempts when Shopify answers 429/430/403/503
const SCAN_CONCURRENCY = 3;      // child sitemaps scanned at the same time
const UA = 'Mozilla/5.0 (compatible; DecorTaste-IndexNow/1.2; +https://decortaste.com/agents/llms.txt)';

function decode(s) {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

const sleep = s => new Promise(res => setTimeout(res, s * 1000));

// Shopify answers bursts of bot-like requests with 429/430; retry with backoff.
async function getText(url, waits = RETRY_WAITS) {
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/xml,text/xml;q=0.9,*/*;q=0.8' } });
    if (r.ok) return r.text();
    await r.body?.cancel();
    if (attempt >= waits.length || ![403, 429, 430, 503].includes(r.status)) {
      const extra = ['server', 'cf-mitigated', 'retry-after'].map(h => r.headers.get(h) && `${h}=${r.headers.get(h)}`).filter(Boolean).join(' ');
      throw new Error(`${r.status} for ${url} after ${attempt + 1} tries${extra ? ` (${extra})` : ''}`);
    }
    await sleep(waits[attempt]);
  }
}

async function childSitemaps() {
  const index = await getText(`https://${HOST}/sitemap.xml`);
  return [...index.matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => decode(m[1])).filter(u => !u.includes('agentic'));
}

// Cheap scan: jump from <lastmod> to <lastmod>, read the <loc> just before it.
function scanSitemap(xml, from, to) {
  const urls = [];
  let scanned = 0;
  let i = 0;
  while ((i = xml.indexOf('<lastmod>', i)) !== -1) {
    const end = xml.indexOf('</lastmod>', i);
    if (end === -1) break;
    const t = Date.parse(xml.slice(i + 9, end));
    const locStart = xml.lastIndexOf('<loc>', i);
    const locEnd = locStart === -1 ? -1 : xml.indexOf('</loc>', locStart);
    scanned++;
    if (locEnd !== -1 && locEnd < i && t >= from && t < to) {
      const loc = decode(xml.slice(locStart + 5, locEnd));
      if (!loc.includes('/pages/indexnow-key')) urls.push(loc);
    }
    i = end + 10;
  }
  return { urls, scanned };
}

async function collect(env, from, to) {
  const subs = await childSitemaps();
  const parts = [];
  for (let i = 0; i < subs.length; i += SCAN_CONCURRENCY) {
    parts.push(...await Promise.all(subs.slice(i, i + SCAN_CONCURRENCY).map(async s => {
      const q = new URLSearchParams({ sm: s, from: String(from), to: String(to) });
      const r = await env.SELF.fetch(`https://self/scan?${q}`);
      if (!r.ok) throw new Error(`scan ${r.status} for ${s}: ${(await r.text()).slice(0, 200)}`);
      return r.json();
    })));
  }
  const urls = [...new Set(parts.flatMap(p => p.urls))];
  return { urls, scanned: parts.reduce((a, p) => a + p.scanned, 0), sitemaps: subs.length };
}

async function submit(urls) {
  const results = [];
  for (let i = 0; i < urls.length; i += 10000) {
    const r = await fetch('https://api.indexnow.org/indexnow', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'User-Agent': UA },
      body: JSON.stringify({ host: HOST, key: KEY, keyLocation: KEY_LOCATION, urlList: urls.slice(i, i + 10000) }),
    });
    results.push({ count: Math.min(10000, urls.length - i), status: r.status, body: (await r.text()).slice(0, 200) });
  }
  return results;
}

async function cronRun(env, scheduledTime) {
  const to = scheduledTime - LAG_MINUTES * 60000;
  const saved = Number(await env.STATE.get('last_to')) || 0;
  const from = Math.max(saved || to - FIRST_RUN_MINUTES * 60000, to - MAX_CATCHUP_DAYS * 86400000);
  if (to <= from) return;
  let summary;
  try {
    const { urls, scanned, sitemaps } = await collect(env, from, to);
    const results = urls.length ? await submit(urls) : [];
    // Advance the window only if every batch was accepted (200/202); otherwise retry next hour.
    const ok = results.every(r => r.status === 200 || r.status === 202);
    if (ok) await env.STATE.put('last_to', String(to));
    summary = { at: new Date().toISOString(), from: new Date(from).toISOString(), to: new Date(to).toISOString(), sitemaps, scanned, changed: urls.length, results, advanced: ok, sample: urls.slice(0, 5) };
  } catch (e) {
    summary = { at: new Date().toISOString(), from: new Date(from).toISOString(), to: new Date(to).toISOString(), error: String(e), advanced: false };
  }
  await env.STATE.put('last_run', JSON.stringify(summary));
  console.log(JSON.stringify(summary));
}

export default {
  async scheduled(event, env) {
    await cronRun(env, event.scheduledTime);
  },
  async fetch(request, env) {
    const u = new URL(request.url);
    const json = o => new Response(JSON.stringify(o, null, 2), { headers: { 'content-type': 'application/json' } });
    if (u.pathname === '/scan') {
      const sm = u.searchParams.get('sm') || '';
      if (!sm.startsWith(`https://${HOST}/sitemap`)) return new Response('bad sitemap', { status: 400 });
      try {
        return json(scanSitemap(await getText(sm), Number(u.searchParams.get('from')), Number(u.searchParams.get('to'))));
      } catch (e) {
        return new Response(String(e), { status: 502 });
      }
    }
    if (u.pathname === '/status') {
      return json({ last_to: new Date(Number(await env.STATE.get('last_to')) || 0).toISOString(), last_run: JSON.parse((await env.STATE.get('last_run')) || 'null') });
    }
    // Dry run: shows what changed in the last N minutes (default 60, max 1 day). Never submits.
    const minutes = Math.min(Number(u.searchParams.get('minutes')) || 60, 1440);
    const now = Date.now();
    const { urls, scanned, sitemaps } = await collect(env, now - minutes * 60000, now);
    return json({ dryRun: true, minutes, sitemaps, scanned, changed: urls.length, sample: urls.slice(0, 10) });
  },
};
