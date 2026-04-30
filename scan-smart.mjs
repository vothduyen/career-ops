#!/usr/bin/env node

/**
 * scan-smart.mjs — API-first scanner with selective Playwright browser fallback
 *
 * Phase 1: Zero-token API scan (Greenhouse, Ashby, Lever) for all companies
 *          with a detectable ATS API endpoint.
 * Phase 2: Playwright browser fallback for companies with no detectable API.
 *          Respects a SPA skip list so companies known to render synchronously
 *          skip the 2-second hydration wait.
 *
 * Usage:
 *   node scan-smart.mjs                          # API + browser fallback (default)
 *   node scan-smart.mjs --dry-run                # preview without writing files
 *   node scan-smart.mjs --company Stripe         # single company (substring match)
 *   node scan-smart.mjs --exclude Google         # skip a company (substring match)
 *   node scan-smart.mjs --api-only               # Phase 1 only, no browser
 *   node scan-smart.mjs --browser-only           # Phase 2 only, skip API phase
 *   node scan-smart.mjs --skip-spa ashby,lever   # disable SPA hydration wait for these ATS types
 */

import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync } from 'fs';
import yaml from 'js-yaml';

const parseYaml = yaml.load;

// ── Config ──────────────────────────────────────────────────────────

const PORTALS_PATH = 'portals.yml';
const SCAN_HISTORY_PATH = 'data/scan-history.tsv';
const PIPELINE_PATH = 'data/pipeline.md';
const APPLICATIONS_PATH = 'data/applications.md';

mkdirSync('data', { recursive: true });

const API_CONCURRENCY = 10;
const BROWSER_CONCURRENCY = 3;
const FETCH_TIMEOUT_MS = 10_000;
const BROWSER_TIMEOUT_MS = 20_000;
const SPA_HYDRATION_MS = 2_000;

// ATS types that render via JavaScript and need a hydration pause after DOMContentLoaded.
// Pass --skip-spa <type,...> to disable the wait for specific types on your network.
const DEFAULT_SPA_TYPES = new Set(['ashby', 'lever', 'workday', 'greenhouse', 'teamtailor']);

// Anchor text patterns that indicate a nav/action link rather than a job title.
// Checked case-insensitively against the start of the link text.
const NAV_PREFIXES = [
  'learn ', 'read ', 'see ', 'explore ', 'follow ', 'download ', 'sign ',
  'get ', 'try ', 'view ', 'check ', 'click ', 'next', 'previous', 'back ',
  'more ', 'home', 'about', 'contact', 'privacy', 'terms', 'blog', 'news',
  'press', 'team', 'careers', 'jobs', 'search', 'filter',
];

// ── ATS type detection ──────────────────────────────────────────────

function detectAtsType(url = '') {
  if (/ashbyhq\.com/.test(url)) return 'ashby';
  if (/lever\.co/.test(url)) return 'lever';
  if (/greenhouse\.io|job-boards/.test(url)) return 'greenhouse';
  if (/myworkdayjobs\.com|workday\.com/.test(url)) return 'workday';
  if (/bamboohr\.com/.test(url)) return 'bamboohr';
  if (/teamtailor\.com/.test(url)) return 'teamtailor';
  return 'custom';
}

// ── API detection ───────────────────────────────────────────────────

function detectApi(company) {
  if (company.api && company.api.includes('greenhouse')) {
    return { type: 'greenhouse', url: company.api };
  }

  const url = company.careers_url || '';

  const ashbyMatch = url.match(/jobs\.ashbyhq\.com\/([^/?#]+)/);
  if (ashbyMatch) {
    return {
      type: 'ashby',
      url: `https://api.ashbyhq.com/posting-api/job-board/${ashbyMatch[1]}?includeCompensation=true`,
    };
  }

  const leverMatch = url.match(/jobs\.lever\.co\/([^/?#]+)/);
  if (leverMatch) {
    return {
      type: 'lever',
      url: `https://api.lever.co/v0/postings/${leverMatch[1]}`,
    };
  }

  const ghEuMatch = url.match(/job-boards(?:\.eu)?\.greenhouse\.io\/([^/?#]+)/);
  if (ghEuMatch && !company.api) {
    return {
      type: 'greenhouse',
      url: `https://boards-api.greenhouse.io/v1/boards/${ghEuMatch[1]}/jobs`,
    };
  }

  return null;
}

// ── API parsers ─────────────────────────────────────────────────────

function parseGreenhouse(json, companyName) {
  return (json.jobs || []).map(j => ({
    title: j.title || '',
    url: j.absolute_url || '',
    company: companyName,
    location: j.location?.name || '',
  }));
}

function parseAshby(json, companyName) {
  return (json.jobs || []).map(j => ({
    title: j.title || '',
    url: j.jobUrl || '',
    company: companyName,
    location: j.location || '',
  }));
}

function parseLever(json, companyName) {
  if (!Array.isArray(json)) return [];
  return json.map(j => ({
    title: j.text || '',
    url: j.hostedUrl || '',
    company: companyName,
    location: j.categories?.location || '',
  }));
}

const PARSERS = { greenhouse: parseGreenhouse, ashby: parseAshby, lever: parseLever };

// ── Fetch with timeout ──────────────────────────────────────────────

async function fetchJson(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

// ── Title filter ────────────────────────────────────────────────────

function buildTitleFilter(titleFilter) {
  const positive = (titleFilter?.positive || []).map(k => k.toLowerCase());
  const negative = (titleFilter?.negative || []).map(k => k.toLowerCase());
  return (title) => {
    const lower = title.toLowerCase();
    const hasPositive = positive.length === 0 || positive.some(k => lower.includes(k));
    const hasNegative = negative.some(k => lower.includes(k));
    return hasPositive && !hasNegative;
  };
}

// ── Dedup ───────────────────────────────────────────────────────────

function loadSeenUrls() {
  const seen = new Set();

  if (existsSync(SCAN_HISTORY_PATH)) {
    for (const line of readFileSync(SCAN_HISTORY_PATH, 'utf-8').split('\n').slice(1)) {
      const url = line.split('\t')[0];
      if (url) seen.add(url);
    }
  }

  if (existsSync(PIPELINE_PATH)) {
    for (const m of readFileSync(PIPELINE_PATH, 'utf-8').matchAll(/- \[[ x]\] (https?:\/\/\S+)/g)) {
      seen.add(m[1]);
    }
  }

  if (existsSync(APPLICATIONS_PATH)) {
    for (const m of readFileSync(APPLICATIONS_PATH, 'utf-8').matchAll(/https?:\/\/[^\s|)]+/g)) {
      seen.add(m[0]);
    }
  }

  return seen;
}

function loadSeenCompanyRoles() {
  const seen = new Set();
  if (existsSync(APPLICATIONS_PATH)) {
    for (const m of readFileSync(APPLICATIONS_PATH, 'utf-8').matchAll(
      /\|[^|]+\|[^|]+\|\s*([^|]+)\s*\|\s*([^|]+)\s*\|/g
    )) {
      const company = m[1].trim().toLowerCase();
      const role = m[2].trim().toLowerCase();
      if (company && role && company !== 'company') {
        seen.add(`${company}::${role}`);
      }
    }
  }
  return seen;
}

// ── Pipeline + history writers ──────────────────────────────────────

function appendToPipeline(offers) {
  if (offers.length === 0) return;

  if (!existsSync(PIPELINE_PATH)) {
    writeFileSync(PIPELINE_PATH, '# Pipeline\n\n## Pendientes\n\n## Procesadas\n', 'utf-8');
  }

  let text = readFileSync(PIPELINE_PATH, 'utf-8');
  const marker = '## Pendientes';
  const idx = text.indexOf(marker);

  if (idx === -1) {
    const procIdx = text.indexOf('## Procesadas');
    const insertAt = procIdx === -1 ? text.length : procIdx;
    const block = `\n${marker}\n\n` + offers.map(o => `- [ ] ${o.url} | ${o.company} | ${o.title}`).join('\n') + '\n\n';
    text = text.slice(0, insertAt) + block + text.slice(insertAt);
  } else {
    const afterMarker = idx + marker.length;
    const nextSection = text.indexOf('\n## ', afterMarker);
    const insertAt = nextSection === -1 ? text.length : nextSection;
    const block = '\n' + offers.map(o => `- [ ] ${o.url} | ${o.company} | ${o.title}`).join('\n') + '\n';
    text = text.slice(0, insertAt) + block + text.slice(insertAt);
  }

  writeFileSync(PIPELINE_PATH, text, 'utf-8');
}

function appendToScanHistory(offers, date) {
  if (!existsSync(SCAN_HISTORY_PATH)) {
    writeFileSync(SCAN_HISTORY_PATH, 'url\tfirst_seen\tportal\ttitle\tcompany\tstatus\n', 'utf-8');
  }
  appendFileSync(
    SCAN_HISTORY_PATH,
    offers.map(o => `${o.url}\t${date}\t${o.source}\t${o.title}\t${o.company}\tadded`).join('\n') + '\n',
    'utf-8'
  );
}

// ── Parallel fetch with concurrency limit ───────────────────────────

async function parallelFetch(tasks, limit) {
  let i = 0;
  async function next() {
    while (i < tasks.length) await tasks[i++]();
  }
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, () => next()));
}

// ── Browser job extraction ──────────────────────────────────────────

/**
 * Returns true if href looks like a job posting detail page rather than a
 * navigation link. Checks known ATS URL patterns first, then falls back to
 * comparing path depth against the company's careers_url.
 */
function looksLikeJobUrl(href, careersUrl) {
  const JOB_PATTERNS = [
    /\/jobs?\//i, /\/position/i, /\/posting/i, /\/opening/i, /\/role\//i,
    /\/apply\//i, /\/vacancy/i, /\/joboffer/i,
    /job-boards\.greenhouse\.io/i, /boards-api\.greenhouse\.io/i,
    /jobs\.lever\.co/i, /jobs\.ashbyhq\.com/i,
    /bamboohr\.com\/careers\/\d/i, /teamtailor\.com\/jobs\//i,
  ];

  if (JOB_PATTERNS.some(p => p.test(href))) return true;

  // URL deeper into the same careers domain = likely a job detail page
  if (careersUrl) {
    try {
      const base = new URL(careersUrl);
      const target = new URL(href);
      if (
        base.hostname === target.hostname &&
        target.pathname.length > base.pathname.length + 4
      ) return true;
    } catch { /* ignore invalid URLs */ }
  }

  return false;
}

function looksLikeNavText(text) {
  const lower = text.toLowerCase();
  return NAV_PREFIXES.some(p => lower.startsWith(p)) || lower === lower.toUpperCase();
}

async function browserScanCompany(page, company, titleFilter, seenUrls, seenCompanyRoles, spaSkipSet, requiredLang = null) {
  const careersUrl = company.careers_url;
  if (!careersUrl) return { jobs: [], atsType: 'unknown', error: 'no careers_url configured' };

  const atsType = detectAtsType(careersUrl);
  const needsHydration = DEFAULT_SPA_TYPES.has(atsType) && !spaSkipSet.has(atsType);

  try {
    await page.goto(careersUrl, { waitUntil: 'domcontentloaded', timeout: BROWSER_TIMEOUT_MS });
    if (needsHydration) await new Promise(r => setTimeout(r, SPA_HYDRATION_MS));

    // Language filter: skip page if html[lang] is set and doesn't match requiredLang.
    // No lang attribute = language unknown, proceed anyway.
    if (requiredLang) {
      const pageLang = await page.evaluate(() => (document.documentElement.lang || '').toLowerCase().trim());
      if (pageLang && !pageLang.startsWith(requiredLang)) {
        return { jobs: [], atsType, skippedLang: pageLang };
      }
    }

    const links = await page.evaluate(() =>
      Array.from(document.querySelectorAll('a[href]'))
        .map(a => ({
          text: (a.textContent || '').trim().replace(/\s+/g, ' '),
          href: a.href,
        }))
        .filter(l => l.text.length >= 10 && /^https?:\/\//.test(l.href))
    );

    const jobs = [];
    for (const link of links) {
      if (looksLikeNavText(link.text)) continue;
      if (!titleFilter(link.text)) continue;
      if (!looksLikeJobUrl(link.href, careersUrl)) continue;
      if (seenUrls.has(link.href)) continue;

      const key = `${company.name.toLowerCase()}::${link.text.toLowerCase()}`;
      if (seenCompanyRoles.has(key)) continue;

      seenUrls.add(link.href);
      seenCompanyRoles.add(key);
      jobs.push({
        title: link.text,
        url: link.href,
        company: company.name,
        location: '',
        source: `browser-${atsType}`,
      });
    }

    return { jobs, atsType };
  } catch (err) {
    return { jobs: [], atsType, error: err.message };
  }
}

// ── Main ────────────────────────────────────────────────────────────

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const apiOnly = args.includes('--api-only');
  const browserOnly = args.includes('--browser-only');

  const companyIdx = args.indexOf('--company');
  const filterCompany = companyIdx !== -1 ? args[companyIdx + 1]?.toLowerCase() : null;

  const excludeIdx = args.indexOf('--exclude');
  const excludeCompany = excludeIdx !== -1 ? args[excludeIdx + 1]?.toLowerCase() : null;

  const skipSpaIdx = args.indexOf('--skip-spa');
  const spaSkipSet = new Set(
    skipSpaIdx !== -1
      ? (args[skipSpaIdx + 1] || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
      : []
  );

  if (!existsSync(PORTALS_PATH)) {
    console.error('Error: portals.yml not found. Run onboarding first.');
    process.exit(1);
  }

  const config = parseYaml(readFileSync(PORTALS_PATH, 'utf-8'));
  const allCompanies = (config.tracked_companies || []).filter(c => c.enabled !== false);
  const titleFilter = buildTitleFilter(config.title_filter);

  // Also pick up skip_spa_hydration from portals.yml smart_scan section
  for (const t of (config.smart_scan?.skip_spa_hydration || [])) {
    spaSkipSet.add(t.toLowerCase());
  }

  // Language filter: e.g. smart_scan.language: en  → skip non-English pages in browser phase
  const requiredLang = (config.smart_scan?.language || '').toLowerCase().trim() || null;

  const targets = allCompanies
    .filter(c => !filterCompany || c.name.toLowerCase().includes(filterCompany))
    .filter(c => !excludeCompany || !c.name.toLowerCase().includes(excludeCompany));

  if (targets.length === 0) {
    console.log('No companies matched the filter. Check --company / --exclude args.');
    process.exit(0);
  }

  const date = new Date().toISOString().slice(0, 10);
  if (dryRun) console.log('(dry run — no files will be written)\n');

  const seenUrls = loadSeenUrls();
  const seenCompanyRoles = loadSeenCompanyRoles();

  const newOffers = [];
  let totalFound = 0, totalFiltered = 0, totalDupes = 0, langSkipped = 0;
  const apiErrors = [];
  const browserErrors = [];
  const browserTargets = [];
  let apiHitCount = 0;

  // ── Phase 1: API scan ──────────────────────────────────────────────

  if (!browserOnly) {
    const withApi = targets.map(c => ({ ...c, _api: detectApi(c) })).filter(c => c._api !== null);
    const withoutApi = targets.filter(c => detectApi(c) === null);

    apiHitCount = withApi.length;
    browserTargets.push(...withoutApi);

    if (withApi.length > 0) {
      console.log(`Phase 1: API scan — ${withApi.length} compan${withApi.length === 1 ? 'y' : 'ies'}`);

      await parallelFetch(
        withApi.map(company => async () => {
          const { type, url } = company._api;
          try {
            const json = await fetchJson(url);
            const jobs = PARSERS[type](json, company.name);
            totalFound += jobs.length;
            for (const job of jobs) {
              if (!titleFilter(job.title)) { totalFiltered++; continue; }
              if (seenUrls.has(job.url)) { totalDupes++; continue; }
              const key = `${job.company.toLowerCase()}::${job.title.toLowerCase()}`;
              if (seenCompanyRoles.has(key)) { totalDupes++; continue; }
              seenUrls.add(job.url);
              seenCompanyRoles.add(key);
              newOffers.push({ ...job, source: `${type}-api` });
            }
          } catch (err) {
            apiErrors.push({ company: company.name, error: err.message });
          }
        }),
        API_CONCURRENCY
      );
    }
  } else {
    browserTargets.push(...targets);
  }

  // ── Phase 2: Browser fallback ──────────────────────────────────────

  if (!apiOnly && browserTargets.length > 0) {
    console.log(
      `Phase 2: Browser scan — ${browserTargets.length} compan${browserTargets.length === 1 ? 'y' : 'ies'} (no API detected)`
    );
    if (spaSkipSet.size > 0) {
      console.log(`  SPA hydration disabled for: ${[...spaSkipSet].join(', ')}`);
    }
    if (requiredLang) {
      console.log(`  Language filter: ${requiredLang} (pages with a different html[lang] are skipped)`);
    }

    let playwright;
    try {
      playwright = await import('playwright');
    } catch {
      console.error('  Error: playwright not installed. Run `npm install` then retry.');
      process.exit(1);
    }

    const browser = await playwright.chromium.launch({ headless: true });

    for (let i = 0; i < browserTargets.length; i += BROWSER_CONCURRENCY) {
      const batch = browserTargets.slice(i, i + BROWSER_CONCURRENCY);
      await Promise.all(
        batch.map(async (company) => {
          const context = await browser.newContext();
          const page = await context.newPage();
          try {
            const result = await browserScanCompany(
              page, company, titleFilter, seenUrls, seenCompanyRoles, spaSkipSet, requiredLang
            );
            if (result.error) {
              browserErrors.push({ company: company.name, error: result.error });
            } else if (result.skippedLang) {
              langSkipped++;
            } else {
              totalFound += result.jobs.length;
              newOffers.push(...result.jobs);
            }
          } finally {
            await context.close().catch(() => {});
          }
        })
      );
    }

    await browser.close().catch(() => {});
  } else if (!apiOnly && browserTargets.length === 0) {
    console.log('Phase 2: skipped — all companies had detectable APIs');
  }

  // ── Write results ──────────────────────────────────────────────────

  if (!dryRun && newOffers.length > 0) {
    appendToPipeline(newOffers);
    appendToScanHistory(newOffers, date);
  }

  // ── Summary ────────────────────────────────────────────────────────

  const w = 26;
  console.log(`\n${'━'.repeat(50)}`);
  console.log(`Smart Scan — ${date}`);
  console.log(`${'━'.repeat(50)}`);
  console.log(`${'Companies targeted:'.padEnd(w)} ${targets.length}`);
  if (!browserOnly) console.log(`${'  via API (Phase 1):'.padEnd(w)} ${apiHitCount}`);
  if (!apiOnly)     console.log(`${'  via Browser (Phase 2):'.padEnd(w)} ${browserTargets.length}`);
  console.log(`${'Total jobs found:'.padEnd(w)} ${totalFound}`);
  console.log(`${'Filtered by title:'.padEnd(w)} ${totalFiltered} removed`);
  console.log(`${'Duplicates:'.padEnd(w)} ${totalDupes} skipped`);
  if (langSkipped > 0) {
    console.log(`${'Lang-skipped (browser):'.padEnd(w)} ${langSkipped} (not ${requiredLang})`);
  }
  console.log(`${'New offers added:'.padEnd(w)} ${newOffers.length}`);

  const allErrors = [
    ...apiErrors.map(e => ({ ...e, phase: 'API' })),
    ...browserErrors.map(e => ({ ...e, phase: 'Browser' })),
  ];

  if (allErrors.length > 0) {
    console.log(`\nErrors (${allErrors.length}):`);
    for (const e of allErrors) console.log(`  ✗ [${e.phase}] ${e.company}: ${e.error}`);
  }

  if (newOffers.length > 0) {
    console.log('\nNew offers:');
    for (const o of newOffers) {
      const loc = o.location ? ` | ${o.location}` : '';
      console.log(`  + ${o.company} | ${o.title}${loc}  [${o.source}]`);
    }
    if (dryRun) {
      console.log('\n(dry run — run without --dry-run to save results)');
    } else {
      console.log(`\nResults saved to ${PIPELINE_PATH} and ${SCAN_HISTORY_PATH}`);
    }
  }

  console.log('\n→ Run /career-ops pipeline to evaluate new offers.');
  console.log('→ Share results and get help: https://discord.gg/8pRpHETxa4');
}

main().catch(err => {
  console.error('Fatal:', err.message);
  process.exit(1);
});
