import type { FlightOffer, FlightSearchInput, FlightSearchResponse } from "@workspace/api-zod";

type AmadeusOffer = {
  id?: string;
  price?: { total?: string; currency?: string };
  validatingAirlineCodes?: string[];
  itineraries?: Array<{
    duration?: string;
    segments?: Array<{
      carrierCode?: string;
      number?: string;
      departure?: { iataCode?: string; at?: string };
      arrival?: { iataCode?: string; at?: string };
    }>;
  }>;
};

let cachedToken: { value: string; expiresAt: number } | undefined;

function hasCredentials(): boolean {
  return Boolean(process.env.AMADEUS_CLIENT_ID && process.env.AMADEUS_CLIENT_SECRET);
}

function apiBase(): string {
  return process.env.AMADEUS_ENV === "production"
    ? "https://api.amadeus.com"
    : "https://test.api.amadeus.com";
}

async function getAccessToken(): Promise<string> {
  if (cachedToken && cachedToken.expiresAt > Date.now() + 30_000) {
    return cachedToken.value;
  }

  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: process.env.AMADEUS_CLIENT_ID ?? "",
    client_secret: process.env.AMADEUS_CLIENT_SECRET ?? "",
  });
  const response = await fetch(`${apiBase()}/v1/security/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!response.ok) {
    throw new Error(`Amadeus token request failed with ${response.status}`);
  }
  const payload = (await response.json()) as { access_token?: string; expires_in?: number };
  if (!payload.access_token) throw new Error("Amadeus did not return an access token");
  cachedToken = {
    value: payload.access_token,
    expiresAt: Date.now() + (payload.expires_in ?? 900) * 1000,
  };
  return payload.access_token;
}

function formatDuration(value?: string): string {
  if (!value) return "—";
  const hours = value.match(/(\d+)H/)?.[1] ?? "0";
  const minutes = value.match(/(\d+)M/)?.[1] ?? "0";
  return `${hours}h ${minutes.padStart(2, "0")}m`;
}

function formatTime(value?: string): string {
  if (!value) return "—";
  const date = new Date(value);
  return new Intl.DateTimeFormat("pl-PL", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function mapLiveOffer(offer: AmadeusOffer, index: number): FlightOffer {
  const itinerary = offer.itineraries?.[0];
  const segments = itinerary?.segments ?? [];
  const first = segments[0];
  const last = segments[segments.length - 1];
  const airline = offer.validatingAirlineCodes?.join(", ") || first?.carrierCode || "—";
  return {
    id: offer.id ?? `amadeus-${index + 1}`,
    airline,
    route: `${first?.departure?.iataCode ?? "—"} → ${last?.arrival?.iataCode ?? "—"}`,
    departure: formatTime(first?.departure?.at),
    arrival: formatTime(last?.arrival?.at),
    duration: formatDuration(itinerary?.duration),
    stops: Math.max(0, segments.length - 1),
    price: Number(offer.price?.total ?? 0),
    currency: offer.price?.currency ?? "EUR",
    source: "LIVE_API_OFFER",
    provider: "Amadeus",
  };
}

function demoOffers(input: FlightSearchInput): FlightSearchResponse {
  const date = new Date(input.departureDate);
  const dateLabel = new Intl.DateTimeFormat("pl-PL", {
    day: "2-digit",
    month: "2-digit",
  }).format(date);
  const offers: FlightOffer[] = [
    {
      id: "demo-1",
      airline: "KL",
      route: `${input.origin} → ${input.destination}`,
      departure: `${dateLabel} · 07:20`,
      arrival: `${dateLabel} · 09:05`,
      duration: "1h 45m",
      stops: 0,
      price: 129,
      currency: "EUR",
      source: "DEMO_OFFER",
      provider: "Demo Travel",
    },
    {
      id: "demo-2",
      airline: "LO",
      route: `${input.origin} → ${input.destination}`,
      departure: `${dateLabel} · 10:40`,
      arrival: `${dateLabel} · 12:35`,
      duration: "1h 55m",
      stops: 0,
      price: 156,
      currency: "EUR",
      source: "DEMO_OFFER",
      provider: "Demo Travel",
    },
    {
      id: "demo-3",
      airline: "LH",
      route: `${input.origin} → ${input.destination}`,
      departure: `${dateLabel} · 14:15`,
      arrival: `${dateLabel} · 17:50`,
      duration: "3h 35m",
      stops: 1,
      price: 184,
      currency: "EUR",
      source: "DEMO_OFFER",
      provider: "Demo Travel",
    },
  ];
  return {
    offers,
    source: "DEMO_OFFER",
    searchedAt: new Date(),
    query: input,
  };
}

export async function searchFlightOffers(input: FlightSearchInput): Promise<FlightSearchResponse> {
  if (!hasCredentials()) return demoOffers(input);

  const token = await getAccessToken();
  const params = new URLSearchParams({
    originLocationCode: input.origin,
    destinationLocationCode: input.destination,
    departureDate: input.departureDate.toISOString().slice(0, 10),
    adults: String(input.adults),
    currencyCode: "EUR",
    max: "8",
  });
  const response = await fetch(`${apiBase()}/v2/shopping/flight-offers?${params}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!response.ok) throw new Error(`Amadeus flight search failed with ${response.status}`);
  const payload = (await response.json()) as { data?: AmadeusOffer[] };
  const offers = (payload.data ?? [])
    .map(mapLiveOffer)
    .sort((left, right) => left.price - right.price);
  return {
    offers,
    source: "LIVE_API_OFFER",
    searchedAt: new Date(),
    query: input,
  };
}