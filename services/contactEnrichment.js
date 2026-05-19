/**
 * Serper (Google results JSON) + Firecrawl scrape → regex extraction.
 */

const SERPER_URL = "https://google.serper.dev/search";
const FIRECRAWL_SCRAPE_URL = "https://api.firecrawl.dev/v2/scrape";

const EMAIL_RE =
  /\b[A-Za-z0-9][A-Za-z0-9._%+-]*@[A-Za-z0-9][A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

const PHONE_RES = [
  /\+1\s*[\-.]?\s*\(?\d{3}\)?[\-.]?\s*\d{3}[\-.]?\s*\d{4}\b/g,
  /\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/g,
];

const SKIP_SCRAPE_HOST_SUBSTRINGS = [
  "google.com/maps",
  "google.com/search",
  "gstatic.com",
];

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function digitsOnly(s) {
  return String(s).replace(/\D/g, "");
}

function phoneKey(s) {
  const d = digitsOnly(s);
  if (d.length >= 10) return d.slice(-10);
  return d;
}

function shouldSkipUrl(url) {
  try {
    const u = url.toLowerCase();
    if (!u.startsWith("http://") && !u.startsWith("https://")) return true;
    return SKIP_SCRAPE_HOST_SUBSTRINGS.some((x) => u.includes(x));
  } catch {
    return true;
  }
}

function extractEmails(text) {
  const found = new Set();
  const badSuffix = /\.(png|jpg|jpeg|gif|webp|svg|css|js)$/i;

  for (const m of text.matchAll(
    /mailto:([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/gi
  )) {
    found.add(m[1].toLowerCase());
  }

  for (const m of text.matchAll(EMAIL_RE)) {
    let e = m[0].toLowerCase();
    if (badSuffix.test(e)) continue;
    if (
      e.startsWith("noreply@") ||
      e.startsWith("donotreply@") ||
      e.includes("example.com") ||
      e.includes("sentry.io") ||
      e.includes("wixpress.com")
    ) {
      continue;
    }
    found.add(e);
  }
  return [...found];
}

function extractPhones(text) {
  const seen = new Set();
  const list = [];
  for (const re of PHONE_RES) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      const raw = m[0].trim();
      const key = phoneKey(raw);
      if (key.length < 10) continue;
      if (seen.has(key)) continue;
      seen.add(key);
      list.push(raw);
    }
  }
  return list;
}

function phonesDifferFromPlaces(webPhones, placesPhone) {
  if (!placesPhone) return webPhones;
  const pk = phoneKey(placesPhone);
  if (!pk || pk.length < 10) return webPhones;
  return webPhones.filter((p) => phoneKey(p) !== pk);
}

async function serperSearch(query, apiKey, num) {
  const res = await fetch(SERPER_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-API-KEY": apiKey,
    },
    body: JSON.stringify({ q: query, num }),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Serper failed (${res.status}): ${text.slice(0, 500)}`);
  }
  const data = JSON.parse(text);
  const organic = Array.isArray(data.organic) ? data.organic : [];
  return organic.map((o) => o.link).filter(Boolean);
}

async function firecrawlMarkdown(url, apiKey) {
  const res = await fetch(FIRECRAWL_SCRAPE_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      url,
      formats: ["markdown"],
    }),
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return { markdown: "", error: text.slice(0, 200) };
  }
  if (!res.ok || data.success === false) {
    return {
      markdown: "",
      error: data.error || data.message || text.slice(0, 200),
    };
  }
  const md = data.data?.markdown ?? data.markdown ?? "";
  return { markdown: typeof md === "string" ? md : "", error: "" };
}

async function scrapeUrlsWithConcurrency(urls, apiKey, scrapeConcurrency, delayMs) {
  const concurrency = Math.max(1, Math.min(scrapeConcurrency || 3, urls.length));
  const chunks = [];
  for (let i = 0; i < urls.length; i += concurrency) {
    chunks.push(urls.slice(i, i + concurrency));
  }

  const allMarkdown = [];
  for (let c = 0; c < chunks.length; c++) {
    const chunk = chunks[c];
    const parts = await Promise.all(
      chunk.map((url) => firecrawlMarkdown(url, apiKey))
    );
    for (const { markdown } of parts) {
      allMarkdown.push(markdown);
    }
    if (c < chunks.length - 1 && delayMs > 0) {
      await sleep(delayMs);
    }
  }
  return allMarkdown;
}

export async function enrichContactsFromWeb(ctx, opts) {
  const {
    serperApiKey,
    firecrawlApiKey,
    maxSerpResults = 8,
    maxPagesToScrape = 3,
    delayMs = 450,
    scrapeConcurrency = 3,
  } = opts;

  const name = String(ctx.businessName ?? "").trim();
  const city = String(ctx.city ?? "").trim();
  const state = String(ctx.state ?? "").trim();
  const phonePlaces = String(ctx.phonePlaces ?? "").trim();

  if (!name) {
    return {
      emailWeb: "",
      phoneWeb: "",
      sourceUrls: "",
      enrichmentNote: "Skipped: missing business name",
    };
  }

  const query = `"${name}" ${city} ${state} contact email phone`;

  let urls = [];
  try {
    urls = await serperSearch(
      query,
      serperApiKey,
      Math.min(Math.max(maxSerpResults, 3), 10)
    );
  } catch (e) {
    return {
      emailWeb: "",
      phoneWeb: "",
      sourceUrls: "",
      enrichmentNote:
        e instanceof Error ? `Serper: ${e.message}` : "Serper error",
    };
  }

  await sleep(delayMs);

  const targets = [];
  const seenUrl = new Set();
  for (const link of urls) {
    if (targets.length >= maxPagesToScrape) break;
    if (!link || shouldSkipUrl(link)) continue;
    if (seenUrl.has(link)) continue;
    seenUrl.add(link);
    targets.push(link);
  }

  if (targets.length === 0) {
    return {
      emailWeb: "",
      phoneWeb: "",
      sourceUrls: "",
      enrichmentNote: "No suitable search result URLs to scrape",
    };
  }

  const emails = new Set();
  const phones = new Set();

  const markdowns = await scrapeUrlsWithConcurrency(
    targets,
    firecrawlApiKey,
    scrapeConcurrency,
    delayMs
  );

  for (const markdown of markdowns) {
    if (markdown && markdown.length > 0) {
      const slice = markdown.slice(0, 400_000);
      for (const em of extractEmails(slice)) emails.add(em);
      for (const p of extractPhones(slice)) phones.add(p);
    }
  }

  const phoneList = phonesDifferFromPlaces([...phones], phonePlaces);

  return {
    emailWeb: [...emails].join("; "),
    phoneWeb: phoneList.join("; "),
    sourceUrls: targets.join(" | "),
    enrichmentNote:
      emails.size || phoneList.length
        ? "OK"
        : "No email/extra phone found on scraped pages",
  };
}

export { sleep };
