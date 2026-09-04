import { z } from "zod";

const MAX_FETCH_TEXT = 20_000;
const MAX_SEARCH_RESULTS = 10;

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

export const WebFetchResponse = z.object({
  url: z.string().url(),
  title: z.string(),
  text: z.string().min(1).max(MAX_FETCH_TEXT),
  source: z.literal("DIRECT_HTTP"),
  trustBoundary: z.literal("UNTRUSTED_WEB_CONTENT"),
  fetchedAt: z.coerce.date(),
});

export type WebSearchInputType = z.infer<typeof WebSearchInput>;
export type WebSearchResponseType = z.infer<typeof WebSearchResponse>;
export type WebFetchInputType = z.infer<typeof WebFetchInput>;
export type WebFetchResponseType = z.infer<typeof WebFetchResponse>;

export class WebAccessError extends Error {
  readonly code:
    | "SEARCH_PROVIDER"
    | "FETCH_FAILED"
    | "UNSAFE_URL"
    | "EMPTY_CONTENT"
    | "HUMAN_BARRIER";

  constructor(
    code: WebAccessError["code"],
    message: string,
  ) {
    super(message);
    this.name = "WebAccessError";
    this.code = code;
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
          "HUMAN_BARRIER",
          `The page requires human access or blocks automated requests (HTTP ${response.status})`,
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
  query: string,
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
    .slice(0, maxResults);
};

export async function searchWeb(
  input: WebSearchInputType,
): Promise<WebSearchResponseType> {
  const maxResults = input.maxResults ?? 5;
  const url = new URL("https://www.bing.com/search");
  url.searchParams.set("format", "rss");
  url.searchParams.set("q", input.query);
  const xml = await requestText(url);
  const results = parseBingRss(xml, input.query, maxResults);
  if (results.length === 0) {
    throw new WebAccessError(
      "SEARCH_PROVIDER",
      "Real web search returned no usable results",
    );
  }
  return WebSearchResponse.parse({
    query: input.query,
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
    source: "DIRECT_HTTP",
    trustBoundary: "UNTRUSTED_WEB_CONTENT",
    fetchedAt: new Date(),
  });
}