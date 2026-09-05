import { z } from "zod";

const MAX_FETCH_TEXT = 20_000;
const MAX_SEARCH_RESULTS = 10;
const BING_MARKET = "nl";
const BING_LANGUAGE = "en";

const SEARCH_NOISE_WORDS = new Set([
  "a",
  "about",
  "agent",
  "agenta",
  "aktualnie",
  "available",
  "be",
  "będzie",
  "best",
  "być",
  "ciebie",
  "compare",
  "dla",
  "docelowym",
  "dostępne",
  "dostępny",
  "find",
  "go",
  "i",
  "in",
  "jako",
  "każdy",
  "który",
  "lokalnego",
  "lokalny",
  "najlepszy",
  "obecnie",
  "of",
  "oraz",
  "pod",
  "podaj",
  "porównaj",
  "samodzielnie",
  "siebie",
  "sprawdź",
  "to",
  "twoim",
  "ma",
  "urządzeniem",
  "użyj",
  "w",
  "will",
  "with",
  "wybieraj",
  "znajdź",
  "źródła",
  "kątem",
]);

const SEARCH_TERM_TRANSLATIONS = new Map([
  ["cena", "price"],
  ["ceny", "prices"],
  ["dostępność", "availability"],
  ["europa", "europe"],
  ["europie", "europe"],
  ["holandia", "netherlands"],
  ["holandii", "netherlands"],
  ["model", "model"],
  ["modele", "models"],
  ["polska", "poland"],
  ["polsce", "poland"],
  ["smartfon", "smartphone"],
  ["smartfony", "smartphones"],
  ["telefon", "phone"],
  ["telefony", "phones"],
]);

/**
 * The planner may receive a long natural-language request, but Bing RSS needs
 * a compact search phrase. Keep this intentionally small and lexical: it is
 * not a second planner and never calls a model.
 */
export const normalizeSearchQuery = (rawQuery: string): string => {
  const tokens = rawQuery
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/[^\p{L}\p{N}+#.-]+/gu, " ")
    .split(/\s+/)
    .map((token) => token.replace(/[.#-]+$/g, ""))
    .filter((token) => token.length > 1 || /^[A-Z]\d+$/i.test(token));
  if (/[.…]\s*$/.test(rawQuery)) tokens.pop();

  const seen = new Set<string>();
  const specificTerms: string[] = [];
  const translatedTerms: string[] = [];
  for (const token of tokens) {
    const key = token.toLocaleLowerCase("pl-PL");
    if (!key || SEARCH_NOISE_WORDS.has(key) || seen.has(key)) continue;
    seen.add(key);
    const translated = SEARCH_TERM_TRANSLATIONS.get(key);
    (translated ? translatedTerms : specificTerms).push(translated ?? token);
    if (specificTerms.length + translatedTerms.length >= 12) break;
  }

  const terms = [...specificTerms, ...translatedTerms];
  const normalized = terms.join(" ").trim();
  return normalized || rawQuery.replace(/\s+/g, " ").trim().slice(0, 160);
};

export const WebSearchInput = z.object({
  query: z.string().trim().min(1).max(200),
  maxResults: z.number().int().min(1).max(MAX_SEARCH_RESULTS).optional(),
});

export const WebSearchResponse = z.object({
  query: z.string(),
  results: z.array(
    z.object({
      title: z.string(),
      url: z.string().url(),
      snippet: z.string(),
    }),
  ),
  source: z.literal("BING_RSS"),
  searchedAt: z.coerce.date(),
});

export const WebFetchInput = z.object({
  url: z.string().url().max(2_000),
});

export const WebDiscoveredLink = z.object({
  title: z.string().max(300),
  url: z.string().url().max(2_000),
});

export const WebFetchResponse = z.object({
  url: z.string().url(),
  title: z.string(),
  text: z.string().min(1).max(MAX_FETCH_TEXT),
  links: z.array(WebDiscoveredLink).max(50),
  source: z.literal("DIRECT_HTTP"),
  trustBoundary: z.literal("UNTRUSTED_WEB_CONTENT"),
  fetchedAt: z.coerce.date(),
});

export type WebSearchInputType = z.infer<typeof WebSearchInput>;
export type WebSearchResponseType = z.infer<typeof WebSearchResponse>;
export type WebFetchInputType = z.infer<typeof WebFetchInput>;
export type WebFetchResponseType = z.infer<typeof WebFetchResponse>;
export type WebDiscoveredLinkType = z.infer<typeof WebDiscoveredLink>;

export class WebAccessError extends Error {
  readonly barrierClass:
    | "ALTERNATIVE_SOURCE"
    | "HUMAN_REQUIRED"
    | "TERMINAL";
  readonly code:
    | "SEARCH_PROVIDER"
    | "FETCH_FAILED"
    | "UNSAFE_URL"
    | "EMPTY_CONTENT"
    | "HUMAN_BARRIER";

  constructor(
    code: WebAccessError["code"],
    message: string,
    barrierClass?: WebAccessError["barrierClass"],
  ) {
    super(message);
    this.name = "WebAccessError";
    this.code = code;
    this.barrierClass =
      barrierClass ??
      (code === "HUMAN_BARRIER"
        ? "HUMAN_REQUIRED"
        : code === "SEARCH_PROVIDER"
          ? "TERMINAL"
          : "ALTERNATIVE_SOURCE");
  }
}

const decodeHtml = (value: string): string =>
  value
    .replace(/&#x([0-9a-f]+);/gi, (_match, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/&#([0-9]+);/g, (_match, decimal: string) =>
      String.fromCodePoint(Number.parseInt(decimal, 10)),
    )
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">");

const stripMarkup = (value: string): string =>
  decodeHtml(
    value
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(
        /<(script|style|noscript|svg|nav|header|footer|form|aside)[^>]*>[\s\S]*?<\/\1>/gi,
        " ",
      )
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim();

const extractDiscoveredLinks = (
  html: string,
  baseUrl: string,
): WebDiscoveredLinkType[] => {
  const links: WebDiscoveredLinkType[] = [];
  const seen = new Set<string>();
  const anchorPattern = /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  for (const match of html.matchAll(anchorPattern)) {
    const href = decodeHtml(match[1] ?? "").trim();
    if (!href || href.startsWith("#") || href.startsWith("mailto:")) continue;
    let url: URL;
    try {
      url = safeUrl(new URL(href, baseUrl).toString());
    } catch {
      continue;
    }
    const canonical = url.toString();
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    const title = stripMarkup(match[2] ?? "") || url.hostname;
    links.push({ title: title.slice(0, 300), url: canonical });
    if (links.length >= 50) break;
  }
  return links;
};

const requestText = async (url: URL): Promise<string> => {
  try {
    const response = await fetch(url, {
      headers: {
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,text/xml;q=0.8",
        "User-Agent": "MojAgentAI/1.0 (real-web-access)",
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        throw new WebAccessError(
          "FETCH_FAILED",
          `The source rejected automated access (HTTP ${response.status}); try an alternative source`,
        );
      }
      throw new WebAccessError(
        "FETCH_FAILED",
        `Web request returned HTTP ${response.status}`,
      );
    }
    const text = await response.text();
    if (
      /(?:please|must|need to|complete|solve|enter)[^<]{0,100}(?:captcha|recaptcha)|verify you are human|sign in to continue|two-factor|multi-factor authentication/i.test(
        text,
      )
    ) {
      throw new WebAccessError(
        "HUMAN_BARRIER",
        "The page requires CAPTCHA, login, or multi-factor authentication",
      );
    }
    return text;
  } catch (error) {
    if (error instanceof WebAccessError) throw error;
    throw new WebAccessError(
      "FETCH_FAILED",
      error instanceof Error ? error.message : "Web request failed",
    );
  }
};

const isBlockedHost = (hostname: string): boolean => {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "metadata.google.internal" ||
    host === "169.254.169.254" ||
    host === "127.0.0.1" ||
    host === "0.0.0.0" ||
    host === "::1"
  ) {
    return true;
  }
  const ipv4 = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!ipv4) return false;
  const octets = ipv4.slice(1).map(Number);
  const [first, second] = octets;
  return (
    octets.some((part) => part < 0 || part > 255) ||
    first === 10 ||
    first === 127 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168) ||
    (first === 169 && second === 254)
  );
};

const safeUrl = (value: string): URL => {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new WebAccessError("UNSAFE_URL", "URL is invalid");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new WebAccessError("UNSAFE_URL", "Only public HTTP(S) URLs are allowed");
  }
  if (isBlockedHost(url.hostname)) {
    throw new WebAccessError("UNSAFE_URL", "Private and local hosts are blocked");
  }
  return url;
};

const parseBingRss = (
  xml: string,
  maxResults: number,
): WebSearchResponseType["results"] => {
  const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)];
  return items
    .map((match) => {
      const item = match[1] ?? "";
      const read = (tag: string) =>
        item.match(new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, "i"))?.[1] ?? "";
      const url = decodeHtml(read("link")).trim();
      const title = stripMarkup(read("title"));
      const snippet = stripMarkup(read("description"));
      return { title, url, snippet };
    })
    .filter((item) => {
      try {
        return Boolean(item.title && item.url && safeUrl(item.url));
      } catch {
        return false;
      }
    })
    .filter((item) => !isObviousAccessPage(item))
    .slice(0, maxResults);
};

const isObviousAccessPage = (item: {
  title: string;
  url: string;
}): boolean => {
  const title = item.title.toLocaleLowerCase("en-US");
  let pathname = "";
  try {
    pathname = new URL(item.url).pathname.toLocaleLowerCase("en-US");
  } catch {
    return true;
  }
  return (
    /\b(?:login|log in|sign in|signin|account dashboard|verify your account|authenticate)\b/.test(
      title,
    ) ||
    /(?:^|\/)(?:login|log-in|signin|sign-in|auth|account|dashboard)(?:\/|$)/.test(
      pathname,
    )
  );
};

export async function searchWeb(
  input: WebSearchInputType,
): Promise<WebSearchResponseType> {
  const maxResults = input.maxResults ?? 5;
  const query = normalizeSearchQuery(input.query);
  const url = new URL("https://www.bing.com/search");
  url.searchParams.set("format", "rss");
  url.searchParams.set("cc", BING_MARKET);
  url.searchParams.set("setlang", BING_LANGUAGE);
  url.searchParams.set("q", query);
  const xml = await requestText(url);
  const results = parseBingRss(xml, maxResults);
  if (results.length === 0) {
    throw new WebAccessError(
      "SEARCH_PROVIDER",
      "Real web search returned no usable results",
    );
  }
  return WebSearchResponse.parse({
    query,
    results,
    source: "BING_RSS",
    searchedAt: new Date(),
  });
}

export async function fetchWebPage(
  input: WebFetchInputType,
): Promise<WebFetchResponseType> {
  const url = safeUrl(input.url);
  const html = await requestText(url);
  const title = stripMarkup(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "");
  const text = stripMarkup(html).slice(0, MAX_FETCH_TEXT);
  if (!text) {
    throw new WebAccessError("EMPTY_CONTENT", "Web page returned no readable text");
  }
  return WebFetchResponse.parse({
    url: url.toString(),
    title: title || url.hostname,
    text,
    links: extractDiscoveredLinks(html, url.toString()),
    source: "DIRECT_HTTP",
    trustBoundary: "UNTRUSTED_WEB_CONTENT",
    fetchedAt: new Date(),
  });
}