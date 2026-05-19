import "dotenv/config";
import express from "express";
import ExcelJS from "exceljs";
import { City, State } from "country-state-city";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import { enrichContactsFromWeb } from "./services/contactEnrichment.js";
import { mapPool } from "./services/asyncPool.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const PLACES_BASE = "https://places.googleapis.com/v1";
const SEARCH_FIELD_MASK =
  "places.name,places.id,places.displayName,places.formattedAddress,places.nationalPhoneNumber,places.googleMapsUri,places.websiteUri";
const DETAILS_FIELD_MASK =
  "id,displayName,formattedAddress,nationalPhoneNumber,googleMapsUri,websiteUri";

function displayText(field) {
  if (!field) return "";
  if (typeof field === "string") return field;
  return field.text ?? "";
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function placesPermissionHint(status, bodyText) {
  if (status !== 403) return "";
  try {
    const j = JSON.parse(bodyText);
    const details = j?.error?.details;
    const reason = Array.isArray(details)
      ? details.find((d) => d?.reason)?.reason
      : undefined;
    if (reason === "API_KEY_SERVICE_BLOCKED") {
      return (
        " Fix: In Google Cloud Console, open the project that owns this API key → APIs & Services → “Enable APIs” → enable Places API (New). " +
        "Then Credentials → select the key → API restrictions → either “Don’t restrict key” (dev only) or restrict to “Places API (New)” (and any other Maps APIs you use). " +
        "Billing must be enabled on the project."
      );
    }
  } catch {
    /* ignore */
  }
  return "";
}

function formatPlacesHttpError(status, bodyText, label) {
  const hint = placesPermissionHint(status, bodyText);
  return `${label} failed (${status}): ${bodyText}${hint}`;
}

async function placesSearchText(apiKey, body, pageToken) {
  const payload = { ...body };
  if (pageToken) payload.pageToken = pageToken;

  const res = await fetch(`${PLACES_BASE}/places:searchText`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Goog-Api-Key": apiKey,
      "X-Goog-FieldMask": SEARCH_FIELD_MASK,
    },
    body: JSON.stringify(payload),
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(formatPlacesHttpError(res.status, text, "Places Text Search"));
  }
  return JSON.parse(text);
}

async function placesGet(apiKey, resourceName) {
  const id = resourceName.startsWith("places/")
    ? resourceName.slice("places/".length)
    : resourceName;
  const url = `${PLACES_BASE}/places/${encodeURIComponent(id)}`;

  const res = await fetch(url, {
    headers: {
      "X-Goog-Api-Key": apiKey,
      "X-Goog-FieldMask": DETAILS_FIELD_MASK,
    },
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(formatPlacesHttpError(res.status, text, "Place Details"));
  }
  return JSON.parse(text);
}

function normalizeWebsite(uri) {
  if (uri == null || typeof uri !== "string") return "";
  return uri.trim();
}

function websiteFromPlace(p) {
  const u = p.websiteUri;
  if (typeof u !== "string") return "";
  return normalizeWebsite(u);
}

function mergePlaceDetail(base, detail) {
  const fromDetail =
    typeof detail.websiteUri === "string" ? detail.websiteUri : undefined;
  const fromBase =
    typeof base.websiteUri === "string" ? base.websiteUri : undefined;
  const websiteUri = normalizeWebsite(fromDetail ?? fromBase ?? "");

  return {
    ...base,
    displayName: detail.displayName ?? base.displayName,
    formattedAddress: detail.formattedAddress ?? base.formattedAddress,
    nationalPhoneNumber:
      detail.nationalPhoneNumber ?? base.nationalPhoneNumber,
    googleMapsUri: detail.googleMapsUri ?? base.googleMapsUri,
    websiteUri,
  };
}

async function enrichWithPlaceDetails(apiKey, places, delayMs) {
  const out = [];
  for (const p of places) {
    if (!p.name) {
      out.push({
        ...p,
        websiteUri: websiteFromPlace(p),
      });
      continue;
    }
    try {
      const detail = await placesGet(apiKey, p.name);
      out.push(mergePlaceDetail(p, detail));
    } catch {
      out.push({ ...p });
    }
    await sleep(delayMs);
  }
  return out;
}

function isValidUsStateCode(code) {
  if (!code || typeof code !== "string") return false;
  const upper = code.trim().toUpperCase();
  return Boolean(State.getStateByCodeAndCountry(upper, "US"));
}

function isValidUsCity(stateCode, cityName) {
  const upper = stateCode.trim().toUpperCase();
  const target = cityName.trim().toLowerCase();
  if (!target) return false;
  const cities = City.getCitiesOfState("US", upper);
  return cities.some((c) => c.name.toLowerCase() === target);
}

function dedupePlaces(places) {
  const seen = new Set();
  const out = [];
  for (const p of places) {
    const key = p.name || p.id || "";
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(p);
  }
  return out;
}

/**
 * Paginate Text Search until Google returns no nextPageToken.
 * Optional PLACES_SEARCH_MAX_PAGES caps iterations as a safety valve (default: none).
 */
async function fetchAllPages(apiKey, searchBody) {
  const envCap = Number(process.env.PLACES_SEARCH_MAX_PAGES);
  const maxIterations =
    Number.isFinite(envCap) && envCap > 0 ? envCap : Number.MAX_SAFE_INTEGER;

  const all = [];
  let pageToken;
  for (let page = 0; page < maxIterations; page++) {
    const data = await placesSearchText(apiKey, searchBody, pageToken);
    const chunk = data.places ?? [];
    for (const p of chunk) {
      all.push(p);
    }
    pageToken = data.nextPageToken;
    if (!pageToken) break;
    await sleep(2100);
  }
  return all;
}

function buildWorkbook(rows) {
  const wb = new ExcelJS.Workbook();
  wb.creator = "Places no-website export";
  wb.created = new Date();
  const sheet = wb.addWorksheet("No website", {
    views: [{ state: "frozen", ySplit: 1 }],
  });

  sheet.columns = [
    { header: "Business name", key: "name", width: 36 },
    { header: "Address", key: "address", width: 42 },
    { header: "Phone (Places)", key: "phonePlaces", width: 18 },
    { header: "Google Maps", key: "maps", width: 40 },
    { header: "Place ID", key: "placeId", width: 28 },
    { header: "Email (web)", key: "emailWeb", width: 34 },
    { header: "Phone (web)", key: "phoneWeb", width: 22 },
    { header: "Contact source URLs", key: "sourceUrls", width: 48 },
    { header: "Enrichment note", key: "enrichmentNote", width: 36 },
  ];

  const headerRow = sheet.getRow(1);
  headerRow.font = { bold: true };
  headerRow.alignment = { vertical: "middle" };

  for (const r of rows) {
    sheet.addRow(r);
  }

  return wb;
}

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const DETAILS_DELAY_MS = Math.max(
  0,
  Number(process.env.PLACES_DETAILS_DELAY_MS) || 100
);

function envNum(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) ? n : fallback;
}

/** Cap web enrichment rows only when ENRICH_MAX_PLACES or maxPlacesToEnrich is set. */
function resolveMaxPlacesEnrich(rowsLength, reqBody) {
  const bodyMax = Number(reqBody.maxPlacesToEnrich);
  if (Number.isFinite(bodyMax) && bodyMax > 0) {
    return Math.min(rowsLength, bodyMax);
  }
  const envMax = Number(process.env.ENRICH_MAX_PLACES);
  if (Number.isFinite(envMax) && envMax > 0) {
    return Math.min(rowsLength, envMax);
  }
  return rowsLength;
}

function truthyBody(val) {
  return (
    val === true ||
    val === "true" ||
    val === 1 ||
    val === "1"
  );
}

app.use(express.json({ limit: "64kb" }));

app.get("/api/geo/us-states", (_req, res) => {
  const states = State.getStatesOfCountry("US")
    .map((s) => ({
      code: s.isoCode,
      name: s.name,
    }))
    .sort((a, b) =>
      a.name.localeCompare(b.name, "en", { sensitivity: "base" })
    );
  res.json({ states });
});

app.get("/api/geo/us-cities/:stateCode", (req, res) => {
  const code = String(req.params.stateCode ?? "")
    .trim()
    .toUpperCase();
  if (!isValidUsStateCode(code)) {
    return res.status(400).json({ error: "Invalid US state code." });
  }
  const cities = City.getCitiesOfState("US", code);
  const names = [...new Set(cities.map((c) => c.name))].sort((a, b) =>
    a.localeCompare(b, "en", { sensitivity: "base" })
  );
  res.json({ cities: names });
});

app.use(express.static(join(__dirname, "public")));

app.post("/api/export-no-website", async (req, res) => {
  const apiKey = process.env.GOOGLE_API_KEY?.trim();
  if (!apiKey) {
    return res.status(500).json({
      error: "Server missing GOOGLE_API_KEY. Copy .env.example to .env and set your key.",
    });
  }

  const businessType = String(req.body.businessType ?? "").trim();
  const city = String(req.body.city ?? "").trim();
  const state = String(req.body.state ?? "").trim().toUpperCase();

  if (!businessType || !city || !state) {
    return res.status(400).json({
      error: "businessType, city, and state are required.",
    });
  }

  if (!isValidUsStateCode(state)) {
    return res.status(400).json({ error: "Invalid US state selection." });
  }

  if (!isValidUsCity(state, city)) {
    return res.status(400).json({
      error: "Selected city is not valid for that state.",
    });
  }

  const enrichWeb = truthyBody(req.body.enrichWebContacts);
  const serperKey = process.env.SERPER_API_KEY?.trim();
  const firecrawlKey = process.env.FIRECRAWL_API_KEY?.trim();

  if (enrichWeb && (!serperKey || !firecrawlKey)) {
    return res.status(400).json({
      error:
        "Web enrichment requires SERPER_API_KEY and FIRECRAWL_API_KEY in your .env file.",
    });
  }

  const enrichDelayMs = Math.max(0, envNum("ENRICH_DELAY_MS", 450));

  const bodySerp = Number(req.body.maxSerpResultsPerPlace);
  const maxSerpResults = Math.min(
    10,
    Math.max(
      3,
      Number.isFinite(bodySerp) && bodySerp > 0
        ? bodySerp
        : envNum("ENRICH_MAX_SERP_RESULTS", 8)
    )
  );

  const bodyScrape = Number(req.body.maxPagesToScrapePerPlace);
  const maxPagesToScrape = Math.min(
    5,
    Math.max(
      1,
      Number.isFinite(bodyScrape) && bodyScrape > 0
        ? bodyScrape
        : envNum("ENRICH_MAX_PAGES_SCRAPE", 3)
    )
  );

  const textQuery = `${businessType} in ${city}, ${state}`;

  const searchBody = {
    textQuery,
    languageCode: "en",
    pageSize: 20,
    rankPreference: "RELEVANCE",
  };

  try {
    let places = dedupePlaces(await fetchAllPages(apiKey, searchBody));
    places = await enrichWithPlaceDetails(apiKey, places, DETAILS_DELAY_MS);

    const noWebsiteOnly = places.filter((p) => !websiteFromPlace(p));

    let rows = noWebsiteOnly.map((p) => ({
      name: displayText(p.displayName),
      address: p.formattedAddress ?? "",
      phonePlaces: p.nationalPhoneNumber ?? "",
      maps: p.googleMapsUri ?? "",
      placeId: p.id ?? (p.name ? p.name.replace(/^places\//, "") : ""),
      emailWeb: "",
      phoneWeb: "",
      sourceUrls: "",
      enrichmentNote: enrichWeb ? "" : "Web enrichment not requested",
    }));

    const maxPlacesEnrich = resolveMaxPlacesEnrich(rows.length, req.body);

    if (enrichWeb) {
      const scrapeConcurrency = Math.min(
        5,
        Math.max(1, envNum("ENRICH_SCRAPE_CONCURRENCY", 3))
      );
      const rowConcurrency = Math.min(
        10,
        Math.max(1, envNum("ENRICH_ROW_CONCURRENCY", 2))
      );

      const workIndices = [];
      for (let i = 0; i < rows.length && i < maxPlacesEnrich; i++) {
        workIndices.push(i);
      }

      await mapPool(rowConcurrency, workIndices, async (rowIdx) => {
        const ext = await enrichContactsFromWeb(
          {
            businessName: rows[rowIdx].name,
            city,
            state,
            phonePlaces: rows[rowIdx].phonePlaces,
          },
          {
            serperApiKey: serperKey,
            firecrawlApiKey: firecrawlKey,
            maxSerpResults,
            maxPagesToScrape,
            delayMs: enrichDelayMs,
            scrapeConcurrency,
          }
        );
        rows[rowIdx] = { ...rows[rowIdx], ...ext };
      });

      for (let i = maxPlacesEnrich; i < rows.length; i++) {
        rows[i].enrichmentNote = "Skipped: enrichment row cap";
      }
    }

    const wb = buildWorkbook(rows);
    const buf = await wb.xlsx.writeBuffer();

    const safe = (s) =>
      String(s)
        .replace(/[^\w\-]+/g, "_")
        .slice(0, 40) || "export";
    const filename = `no-website_${safe(businessType)}_${safe(city)}_${safe(state)}.xlsx`;

    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    return res.send(Buffer.from(buf));
  } catch (e) {
    console.error(e);
    return res.status(502).json({
      error:
        e instanceof Error
          ? e.message
          : "Places request failed. Check API billing and Places API (New) enablement.",
    });
  }
});

app.listen(PORT, () => {
  console.log(`http://localhost:${PORT}`);
});
