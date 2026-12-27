import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import * as cheerio from 'cheerio';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const INPUT_DIR = path.join(__dirname, '..', '_input');
const LINKS_FILE = path.join(__dirname, '..', 'LINKS.md');

// User-Agent to mimic a browser
const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

export function isChallengeOrBlockPage(html) {
  if (!html) return true;
  if (html.includes('Περιμένε μια στιγμή') || html.includes('Περιμένετε μια στιγμή')) return true;
  if (html.includes('Just a moment...') && html.includes('Cloudflare')) return true;
  if (html.includes('cf-browser-verification') || html.includes('challenge-running') || html.includes('cf_chl_prog')) return true;
  if (html.length < 15000 && html.includes('spinner') && html.includes('setTimeout')) return true;
  return false;
}

export function getSlug(url) {
  try {
    const parsed = new URL(url);
    let name = parsed.hostname.replace('www.', '');
    let pathname = parsed.pathname.replace(/^\/|\/$/g, '').replace(/\//g, '-');
    if (pathname) {
      name = `${name}_${pathname}`;
    }
    if (parsed.search) {
      const searchClean = parsed.search.replace(/^\?/, '').replace(/[&=]/g, '-');
      name = `${name}_${searchClean}`;
    }
    // Limit name length and remove non-alphanumeric chars for filename safety
    return name.replace(/[^a-zA-Z0-9_-]/g, '_').substring(0, 100);
  } catch (e) {
    return url.replace(/[^a-zA-Z0-9_-]/g, '_').substring(0, 50);
  }
}

// ----------------------------------------------------
// AOS seasonal / annual program discovery
// ----------------------------------------------------
// AOS publishes a new program page every season/year under a new slug
// (e.g. /programma-exormiseon-ianouarios-2026-septemvrios-2026/ -> /programma-exormiseon-2027/).
// We discover these automatically through two independent channels:
//   1. Links to /programma-* found on the "current & upcoming" page (HTML).
//   2. The public WordPress REST pages endpoint, ordered by last modification.
// Channel 2 keeps working even if AOS stops linking the new program from the
// "current & upcoming" page.
export const AOS_PAGES_API_URL = 'https://aos.gr/wp-json/wp/v2/pages?per_page=30&orderby=modified&order=desc&_fields=link,slug,modified';

export function normalizeAosProgramUrl(href) {
  if (!href || typeof href !== 'string') return null;
  const trimmed = href.trim();
  if (!trimmed.startsWith('https://aos.gr/programma-')) return null;
  if (trimmed.includes('/tag/') || trimmed.includes('/category/') || trimmed.includes('/wp-content/')) return null;
  return trimmed.split('#')[0].split('?')[0].replace(/\/$/, '') + '/';
}

function maxYearIn(str) {
  const years = [...String(str || '').matchAll(/(20\d{2})/g)].map(m => parseInt(m[1], 10));
  return years.length ? Math.max(...years) : 0;
}

/**
 * Extracts AOS /programma-* links from an HTML page.
 */
export function extractAosProgramLinksFromHtml(html) {
  if (!html) return [];
  const $ = cheerio.load(html);
  const found = [];
  $('a').each((i, el) => {
    const clean = normalizeAosProgramUrl($(el).attr('href'));
    if (clean && !found.includes(clean)) found.push(clean);
  });
  return found;
}

/**
 * Extracts current/future AOS program pages from the WP REST pages endpoint.
 * Kept: pages whose slug references a future year, or the current year AND were
 * modified within the last `recentDays` days. This ignores old programs such as
 * programma-exormiseon-dekemvriou-2025 or programma-exormiseon-2025-2026.
 */
export function extractAosProgramLinksFromPagesApi(raw, currentYear = new Date().getFullYear(), now = new Date(), recentDays = 120) {
  let pages;
  try {
    pages = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    return [];
  }
  if (!Array.isArray(pages)) return [];
  const found = [];
  for (const page of pages) {
    const slug = String(page?.slug || '');
    if (!slug.startsWith('programma-')) continue;
    const slugYear = maxYearIn(slug);
    if (slugYear < Number(currentYear)) continue;
    if (slugYear === Number(currentYear)) {
      const modified = Date.parse(page?.modified || '');
      if (!Number.isFinite(modified) || (now.getTime() - modified) > recentDays * 86400000) continue;
    }
    const clean = normalizeAosProgramUrl(page.link || `https://aos.gr/${slug}/`);
    if (clean && !found.includes(clean)) found.push(clean);
  }
  return found;
}

/**
 * Clears stale scraped artifacts in _input/ before a fresh fetch run
 * so old club pages or retired URLs can never pollute parse-events.js.
 */
export function cleanInputDir(inputDir = INPUT_DIR) {
  if (!fs.existsSync(inputDir)) {
    fs.mkdirSync(inputDir, { recursive: true });
    return 0;
  }

  let removed = 0;
  for (const entry of fs.readdirSync(inputDir)) {
    const fullPath = path.join(inputDir, entry);
    try {
      const stat = fs.statSync(fullPath);
      if (!stat.isFile()) continue;
      if (
        entry.endsWith('.html') ||
        entry.endsWith('.txt') ||
        entry === 'fetch-status.json' ||
        entry === 'link-config.json' ||
        entry === 'content-hashes.json' ||
        entry === 'content-hashes-old.json'
      ) {
        fs.unlinkSync(fullPath);
        removed++;
      }
    } catch (err) {
      console.warn(`Warning: could not remove stale file ${entry}:`, err.message);
    }
  }
  return removed;
}

/**
 * Merges newly fetched content hashes with previous hashes so URLs that failed
 * to fetch (e.g. Cloudflare 403 / timeout) retain their last known hash instead
 * of being wiped out.
 */
export function mergeContentHashes(previousHashes = {}, newHashes = {}, fetchLogs = {}) {
  const merged = { ...newHashes };
  const failedHosts = new Set();

  for (const [url, log] of Object.entries(fetchLogs)) {
    if (!log || !log.success) {
      if (previousHashes[url]) {
        merged[url] = previousHashes[url];
      }
      try {
        failedHosts.add(new URL(url).hostname.replace(/^www\./, '').toLowerCase());
      } catch {
        // Ignore malformed URLs
      }
    }
  }

  // Also preserve hashes for dynamically discovered child URLs on hosts whose parent URL failed
  if (failedHosts.size > 0) {
    for (const [prevUrl, prevHash] of Object.entries(previousHashes)) {
      if (merged[prevUrl]) continue;
      try {
        const host = new URL(prevUrl).hostname.replace(/^www\./, '').toLowerCase();
        if (failedHosts.has(host)) {
          merged[prevUrl] = prevHash;
        }
      } catch {
        // Ignore malformed URLs
      }
    }
  }

  return merged;
}

export async function fetchViaRelay(url, {
  relayUrl = process.env.CF_FETCH_RELAY_URL,
  relayToken = process.env.CF_FETCH_RELAY_TOKEN,
  fetchImpl = fetch,
  timeoutMs = 25000
} = {}) {
  const cleanBase = String(relayUrl || '').trim().replace(/\/+$/, '');
  const cleanToken = String(relayToken || '').trim();
  if (!cleanBase || !cleanToken) return null;

  const endpoint = `${cleanBase}/fetch?url=${encodeURIComponent(url)}`;
  console.log(`Attempting Cloudflare Worker fallback relay for: ${url}...`);
  try {
    const response = await fetchImpl(endpoint, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        'Authorization': `Bearer ${cleanToken}`,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.9,*/*;q=0.8',
      },
    });

    if (!response.ok) {
      console.warn(`Relay fallback returned HTTP ${response.status} for ${url}.`);
      return { html: null, success: false, status: `Relay HTTP error! status: ${response.status}`, code: response.status, viaRelay: true };
    }

    const html = await response.text();
    if (isChallengeOrBlockPage(html)) {
      console.warn(`Relay fallback also received challenge/block page (${html.length} bytes) for ${url}.`);
      return { html: null, success: false, status: 'Cloudflare / Anti-bot Challenge Detected', code: 403, viaRelay: true };
    }

    console.log(`✅ Recovered ${url} via Cloudflare Worker fallback relay (${html.length} bytes).`);
    return { html, success: true, status: 'OK (via relay)', code: response.status, viaRelay: true };
  } catch (error) {
    console.warn(`Relay fallback failed for ${url}: ${error.message}`);
    return { html: null, success: false, status: `Relay error: ${error.message}`, code: 0, viaRelay: true };
  }
}

export async function fetchPage(url, retries = 3, options = {}) {
  const {
    fetchImpl = fetch,
    retryDelayScaleMs = 1000,
    timeoutMs = 25000,
    relayUrl = process.env.CF_FETCH_RELAY_URL,
    relayToken = process.env.CF_FETCH_RELAY_TOKEN
  } = options;

  let lastFailure = { html: null, success: false, status: 'Unknown fetch failure', code: 0 };

  for (let attempt = 1; attempt <= retries; attempt++) {
    console.log(`Fetching (attempt ${attempt}/${retries}): ${url}...`);
    try {
      const response = await fetchImpl(url, {
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          'User-Agent': USER_AGENT,
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
          'Accept-Language': 'el-GR,el;q=0.9,en-US;q=0.8,en;q=0.7',
          'Sec-Ch-Ua': '"Chromium";v="124", "Google Chrome";v="124", "Not-A.Brand";v="99"',
          'Sec-Ch-Ua-Mobile': '?0',
          'Sec-Ch-Ua-Platform': '"macOS"',
          'Sec-Fetch-Dest': 'document',
          'Sec-Fetch-Mode': 'navigate',
          'Sec-Fetch-Site': 'none',
          'Sec-Fetch-User': '?1',
          'Upgrade-Insecure-Requests': '1',
        },
      });

      if (!response.ok) {
        if (attempt < retries && (response.status >= 500 || response.status === 429)) {
          console.warn(`Attempt ${attempt} returned HTTP ${response.status}. Retrying in ${attempt * 3}s...`);
          await new Promise(r => setTimeout(r, attempt * 3 * retryDelayScaleMs));
          continue;
        }
        lastFailure = { html: null, success: false, status: `HTTP error! status: ${response.status}`, code: response.status };
        break;
      }

      const html = await response.text();

      if (isChallengeOrBlockPage(html)) {
        if (attempt < retries) {
          console.warn(`Attempt ${attempt} received Cloudflare / anti-bot challenge page (${html.length} bytes). Retrying in ${attempt * 4}s...`);
          await new Promise(r => setTimeout(r, attempt * 4 * retryDelayScaleMs));
          continue;
        }
        lastFailure = { html: null, success: false, status: 'Cloudflare / Anti-bot Challenge Detected', code: 403 };
        break;
      }

      return { html, success: true, status: 'OK', code: response.status };
    } catch (error) {
      if (attempt < retries) {
        console.warn(`Attempt ${attempt} failed with network error: ${error.message}. Retrying in ${attempt * 3}s...`);
        await new Promise(r => setTimeout(r, attempt * 3 * retryDelayScaleMs));
        continue;
      }
      console.error(`Failed to fetch ${url} after ${retries} attempts:`, error.message);
      lastFailure = { html: null, success: false, status: error.message, code: 0 };
      break;
    }
  }

  // Additive fallback: only when direct fetch failed due to IP block (403/429), 5xx, or network error (not 404)
  const eligibleForRelay = lastFailure.code === 403 || lastFailure.code === 429 || lastFailure.code === 0 || lastFailure.code >= 500;
  if (eligibleForRelay && relayUrl && relayToken) {
    const relayResult = await fetchViaRelay(url, { relayUrl, relayToken, fetchImpl, timeoutMs });
    if (relayResult && relayResult.success) {
      return relayResult;
    }
  }

  return lastFailure;
}

export async function main() {
  if (!fs.existsSync(LINKS_FILE)) {
    console.error(`LINKS.md not found at ${LINKS_FILE}`);
    process.exit(1);
  }

  // Clear stale _input files so retired/old pages can never contaminate parsing
  const removedCount = cleanInputDir(INPUT_DIR);
  console.log(`Prepared ${INPUT_DIR} (removed ${removedCount} stale file(s)).`);

  // Preserve previous content hashes if file exists
  const currentHashFile = path.join(__dirname, '../src/data/content-hashes.json');
  const oldHashFile = path.join(__dirname, '../src/data/content-hashes-old.json');
  let previousHashes = {};
  if (fs.existsSync(currentHashFile)) {
    try {
      previousHashes = JSON.parse(fs.readFileSync(currentHashFile, 'utf-8'));
    } catch {
      previousHashes = {};
    }
    fs.copyFileSync(currentHashFile, oldHashFile);
  }

  const content = fs.readFileSync(LINKS_FILE, 'utf-8');
  const lines = content.split('\n');
  const linkConfig = {};
  let currentClub = '';

  const urlRegex = /https?:\/\/[^\s]+/i;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    // Check for Heading (# Club Name)
    if (trimmed.startsWith('#')) {
      currentClub = trimmed.replace(/^#\s*/, '').trim();
      linkConfig[currentClub] = [];
      continue;
    }

    // Check for List item (- URL)
    if (trimmed.startsWith('-') && currentClub) {
      const match = trimmed.match(urlRegex);
      if (match) {
        let cleanUrl = match[0].replace(/[,;()]$/, '').trim();
        linkConfig[currentClub].push(cleanUrl);
      }
    }
  }

  // Flatten active URLs for crawling
  const urls = [];
  for (const [, clubUrls] of Object.entries(linkConfig)) {
    for (const url of clubUrls) {
      if (!urls.includes(url)) {
        urls.push(url);
      }
    }
  }

  console.log(`Found ${urls.length} initial URLs to fetch in LINKS.md:`);
  urls.forEach((u, i) => console.log(`  [${i + 1}] ${u}`));

  const fetchLogs = {};
  const newHashes = {};
  // URL -> discovery channel, for source pages that are NOT listed in LINKS.md
  const discoveredSources = {};
  const registerDiscoveredSource = (club, url, via) => {
    if (urls.includes(url)) return false;
    console.log(`✨ Dynamically discovered new ${club} program URL (${via}): ${url}`);
    urls.push(url);
    discoveredSources[url] = { club, via };
    if (linkConfig[club] && !linkConfig[club].includes(url)) {
      linkConfig[club].push(url);
    }
    return true;
  };

  // Discovery channel 2 for AOS: WordPress REST pages endpoint (fetched in-memory only,
  // never written to _input/ so it cannot leak into the parsers).
  if (linkConfig['ΑΟΣ']) {
    try {
      const apiResult = await fetchPage(AOS_PAGES_API_URL, 2);
      if (apiResult.success) {
        const athensYear = Number(new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Athens', year: 'numeric' }).format(new Date()));
        for (const url of extractAosProgramLinksFromPagesApi(apiResult.html, athensYear)) {
          registerDiscoveredSource('ΑΟΣ', url, 'aos-wp-pages-api');
        }
      } else {
        console.warn(`AOS pages API discovery skipped: ${apiResult.status}`);
      }
    } catch (e) {
      console.error('Error discovering AOS program pages via WP REST API:', e.message);
    }
  }

  // Process queue to allow dynamic link discovery
  for (let idx = 0; idx < urls.length; idx++) {
    const url = urls[idx];
    const slug = getSlug(url);
    const outputPath = path.join(INPUT_DIR, `${slug}.html`);

    const result = await fetchPage(url);
    fetchLogs[url] = {
      success: result.success,
      status: result.status,
      code: result.code,
      size: result.html ? result.html.length : 0,
      slug,
      ...(result.viaRelay ? { viaRelay: true } : {}),
      ...(discoveredSources[url] ? { discovered: true, discoveredVia: discoveredSources[url].via } : {})
    };

    if (result.html) {
      fs.writeFileSync(outputPath, result.html, 'utf-8');
      console.log(`Saved ${url} -> ${outputPath} (${result.html.length} bytes)`);
      const hash = crypto.createHash('sha256').update(result.html).digest('hex');
      newHashes[url] = hash;

      // Dynamic discovery for AOS seasonal program URLs
      if (url.includes('aos.gr/trechouses-kai-eperchomenes-anavaseis-kai-ekdiloseis')) {
        try {
          for (const cleanHref of extractAosProgramLinksFromHtml(result.html)) {
            registerDiscoveredSource('ΑΟΣ', cleanHref, 'aos-current-page-link');
          }
        } catch (e) {
          console.error('Error discovering AOS dynamic links:', e.message);
        }
      }

      // Dynamic pagination discovery for EPOS Filis Tribe Events REST API
      if (url.includes('eposfilis.gr/wp-json/tribe/events/v1/events')) {
        try {
          const parsed = JSON.parse(result.html);
          if (parsed && parsed.next_rest_url && parsed.next_rest_url.startsWith('https://eposfilis.gr/')) {
            const nextApiUrl = parsed.next_rest_url.trim();
            const pageMatch = nextApiUrl.match(/[?&]page=(\d+)/);
            const pageNum = pageMatch ? parseInt(pageMatch[1], 10) : 2;
            if (pageNum <= 5 && !urls.includes(nextApiUrl)) {
              console.log(`✨ Dynamically discovered EPOS Filis API pagination URL: ${nextApiUrl}`);
              urls.push(nextApiUrl);
              if (linkConfig['ΕΠΟΣ Φυλής'] && !linkConfig['ΕΠΟΣ Φυλής'].includes(nextApiUrl)) {
                linkConfig['ΕΠΟΣ Φυλής'].push(nextApiUrl);
              }
            }
          }
        } catch (e) {
          console.error('Error discovering EPOS Filis API pagination:', e.message);
        }
      }

      // Dynamic pagination discovery for EPOS Filis Tribe Events list view
      if (url.includes('eposfilis.gr/events/category/')) {
        try {
          const $ = cheerio.load(result.html);
          const nextHref = $('a.tribe-events-c-nav__next').attr('href');
          if (nextHref && nextHref.startsWith('https://eposfilis.gr/')) {
            const cleanNext = nextHref.split('#')[0].trim();
            const pageMatch = cleanNext.match(/\/page\/(\d+)/);
            const pageNum = pageMatch ? parseInt(pageMatch[1], 10) : 2;
            if (pageNum <= 5 && !urls.includes(cleanNext)) {
              console.log(`✨ Dynamically discovered EPOS Filis pagination URL: ${cleanNext}`);
              urls.push(cleanNext);
              if (linkConfig['ΕΠΟΣ Φυλής'] && !linkConfig['ΕΠΟΣ Φυλής'].includes(cleanNext)) {
                linkConfig['ΕΠΟΣ Φυλής'].push(cleanNext);
              }
            }
          }
        } catch (e) {
          console.error('Error discovering EPOS Filis pagination:', e.message);
        }
      }

      // Dynamic pagination discovery if EOS Acharnon HTML page is used
      if (url.includes('eosacharnon.xmiddleware.com/el') && !url.includes('page=')) {
        try {
          const $ = cheerio.load(result.html);
          const pageText = $('span:contains("Σελίδα")').text().trim();
          const m = pageText.match(/Σελίδα\s+1\s+από\s+(\d+)/i);
          if (m) {
            const totalPages = Math.min(parseInt(m[1], 10), 10);
            for (let p = 2; p <= totalPages; p++) {
              const nextUrl = `https://eosacharnon.xmiddleware.com/el?page=${p}`;
              if (!urls.includes(nextUrl)) {
                console.log(`✨ Dynamically discovered EOS Acharnon pagination URL: ${nextUrl}`);
                urls.push(nextUrl);
                if (linkConfig['ΕΟΣ Αχαρνών'] && !linkConfig['ΕΟΣ Αχαρνών'].includes(nextUrl)) {
                  linkConfig['ΕΟΣ Αχαρνών'].push(nextUrl);
                }
              }
            }
          }
        } catch (e) {
          console.error('Error discovering EOS Acharnon pagination:', e.message);
        }
      }
    }
    // Small delay between requests to avoid rate limits
    await new Promise(resolve => setTimeout(resolve, 3000));
  }

  // Save the final structured config for parse-events.js
  const configPath = path.join(INPUT_DIR, 'link-config.json');
  fs.writeFileSync(configPath, JSON.stringify(linkConfig, null, 2), 'utf-8');
  console.log(`Saved link configuration mapping to ${configPath}`);

  const discoveredList = Object.entries(discoveredSources);
  if (discoveredList.length > 0) {
    console.log(`\n⚠️  ${discoveredList.length} source page(s) were auto-discovered but are NOT listed in LINKS.md:`);
    for (const [url, meta] of discoveredList) {
      console.log(`  - [${meta.club}] ${url} (via ${meta.via})`);
      if (process.env.GITHUB_ACTIONS === 'true') {
        console.log(`::warning title=New ${meta.club} source discovered::${url} is being scraped automatically but is not listed in LINKS.md. Add it to LINKS.md to make it permanent.`);
      }
    }
  }

  const reportPath = path.join(INPUT_DIR, 'fetch-status.json');
  fs.writeFileSync(reportPath, JSON.stringify(fetchLogs, null, 2), 'utf-8');
  console.log(`Saved fetch report to ${reportPath}`);

  const contentHashes = mergeContentHashes(previousHashes, newHashes, fetchLogs);
  fs.writeFileSync(currentHashFile, JSON.stringify(contentHashes, null, 2), 'utf-8');
  console.log(`Saved content SHA-256 hashes to ${currentHashFile}`);

  console.log('\nAll crawls finished.');
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  main();
}
