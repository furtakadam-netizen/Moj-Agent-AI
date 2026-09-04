import type { FlightSearchInput } from "@workspace/api-zod";

const CITY_CODES: Record<string, string> = {
  amsterdam: "AMS",
  amsterdamu: "AMS",
  barcelona: "BCN",
  barcelony: "BCN",
  berlin: "BER",
  berlina: "BER",
  gdansk: "GDN",
  gdańsk: "GDN",
  krakow: "KRK",
  kraków: "KRK",
  krakowa: "KRK",
  lisbon: "LIS",
  lizbona: "LIS",
  london: "LHR",
  londyn: "LHR",
  londynu: "LHR",
  madrid: "MAD",
  madryt: "MAD",
  madrytu: "MAD",
  "new york": "JFK",
  "nowy jork": "JFK",
  "nowego jorku": "JFK",
  paris: "CDG",
  paryż: "CDG",
  paryża: "CDG",
  prague: "PRG",
  praga: "PRG",
  pragi: "PRG",
  rome: "FCO",
  rzym: "FCO",
  rzymu: "FCO",
  warsaw: "WAW",
  warszawa: "WAW",
  warszawy: "WAW",
  wroclaw: "WRO",
  wrocław: "WRO",
  wrocławia: "WRO",
  lizbony: "LIS",
  gdańska: "GDN",
};

const MONTHS: Record<string, number> = {
  stycznia: 0,
  lutego: 1,
  marca: 2,
  kwietnia: 3,
  maja: 4,
  czerwca: 5,
  lipca: 6,
  sierpnia: 7,
  września: 8,
  października: 9,
  listopada: 10,
  grudnia: 11,
};

function normalizeCity(value: string): string | undefined {
  const normalized = value.trim().toLowerCase().replace(/\s+/g, " ");
  if (/^[a-z]{3}$/i.test(normalized)) return normalized.toUpperCase();
  return CITY_CODES[normalized];
}

function parseDate(message: string): Date | undefined {
  const now = new Date();
  const relative = message.match(/\b(jutro|dzisiaj|dziś)\b/i);
  if (relative) {
    const date = new Date(now);
    if (relative[1].toLowerCase() === "jutro") date.setDate(date.getDate() + 1);
    date.setHours(0, 0, 0, 0);
    return date;
  }

  const iso = message.match(/\b(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})\b/);
  if (iso) {
    return new Date(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
  }

  const european = message.match(/\b(\d{1,2})[./-](\d{1,2})(?:[./-](20\d{2}))?\b/);
  if (european) {
    return new Date(
      Number(european[3] ?? now.getFullYear()),
      Number(european[2]) - 1,
      Number(european[1]),
    );
  }

  const written = message.match(
    /\b(\d{1,2})\s+(stycznia|lutego|marca|kwietnia|maja|czerwca|lipca|sierpnia|września|października|listopada|grudnia)(?:\s+(20\d{2}))?\b/i,
  );
  if (written) {
    return new Date(
      Number(written[3] ?? now.getFullYear()),
      MONTHS[written[2].toLowerCase()],
      Number(written[1]),
    );
  }
  return undefined;
}

export function parseFlightRequest(message: string): FlightSearchInput | undefined {
  const route = message.match(
    /\b(?:z|od)\s+([A-Za-zĄąĆćĘęŁłŃńÓóŚśŹźŻż ]+?)\s+(?:do|->|–|-)\s+([A-Za-zĄąĆćĘęŁłŃńÓóŚśŹźŻż ]+?)(?=\s+\d{1,2}[./-]|\s+\d{1,2}\s+|\s+20\d{2}[-/.]|\s+(?:w|dnia|na|dla)\b|[,.!?]|$)/i,
  );
  const fallbackRoute = message.match(
    /\b([A-Za-zĄąĆćĘęŁłŃńÓóŚśŹźŻż]{3})\s*(?:-|–|->)\s*([A-Za-zĄąĆćĘęŁłŃńÓóŚśŹźŻż]{3})\b/i,
  );
  const origin = normalizeCity(route?.[1] ?? fallbackRoute?.[1] ?? "");
  const destination = normalizeCity(route?.[2] ?? fallbackRoute?.[2] ?? "");
  const departureDate = parseDate(message);
  const adultsMatch = message.match(
    /\b(\d+)\s*(?:osób|osoby|pasażer(?:ów|owie)?|dorosłych)\b/i,
  );
  const adults = adultsMatch ? Math.min(9, Math.max(1, Number(adultsMatch[1]))) : 1;

  if (!origin || !destination || !departureDate || origin === destination) {
    return undefined;
  }

  return { origin, destination, departureDate, adults };
}

export interface TripSearchInput {
  origin: string;
  destination: string;
  departureDate: Date;
  adults: number;
}

function findKnownCity(message: string): string | undefined {
  const entries = Object.entries(CITY_CODES).sort(
    ([left], [right]) => right.length - left.length,
  );
  const found = entries.find(([name]) => {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?:^|\\s)${escaped}(?:$|\\s|[,.!?])`, "i").test(message);
  });
  return found?.[1];
}

export function parseTripRequest(message: string): TripSearchInput | undefined {
  const flight = parseFlightRequest(message);
  if (flight) return flight;
  const departureDate = parseDate(message);
  const cityMatch = message.match(
    /\b(?:do|na)\s+([A-Za-zĄąĆćĘęŁłŃńÓóŚśŹźŻż ]+?)(?=\s+(?:na|od|dla|w|dnia)\b|[,.!?]|$)/i,
  );
  const destination =
    normalizeCity(cityMatch?.[1] ?? "") ?? findKnownCity(message);
  const adultsMatch = message.match(
    /\b(\d+)\s*(?:osób|osoby|pasażer(?:ów|owie)?|dorosłych)\b/i,
  );
  const adults = adultsMatch
    ? Math.min(9, Math.max(1, Number(adultsMatch[1])))
    : 1;
  if (!destination || !departureDate) return undefined;
  return {
    origin: "WAW",
    destination,
    departureDate,
    adults,
  };
}

export function formatDateForUser(date: Date): string {
  return new Intl.DateTimeFormat("pl-PL", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).format(date);
}