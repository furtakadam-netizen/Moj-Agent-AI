import { z } from "zod";

export const SearchTransportInput = z.object({
  origin: z.string().trim().min(2).max(80),
  destination: z.string().trim().min(2).max(80),
  date: z.coerce.date(),
  time: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
    .optional(),
  passengers: z.number().int().min(1).max(9),
  mode: z.enum([
    "airport_transfer",
    "public_transport",
    "taxi",
    "shuttle",
    "any",
  ]),
});

export const TransportOption = z.object({
  id: z.string().min(1),
  mode: z.enum([
    "airport_transfer",
    "public_transport",
    "taxi",
    "shuttle",
  ]),
  route: z.string().min(1),
  durationMinutes: z.number().int().positive(),
  price: z.number().nonnegative(),
  currency: z.string().length(3),
  instructions: z.string().min(1),
  source: z.enum(["LIVE", "DEMO"]),
  provider: z.string().min(1),
});

export const TransportSearchResponse = z.object({
  options: z.array(TransportOption),
  source: z.enum(["LIVE", "DEMO"]),
  searchedAt: z.coerce.date(),
  query: SearchTransportInput,
});

export type TransportSearchInput = z.infer<typeof SearchTransportInput>;
export type TransportSearchResponse = z.infer<typeof TransportSearchResponse>;

export interface TransportSearchProvider {
  readonly name: string;
  search(input: TransportSearchInput): Promise<TransportSearchResponse>;
}

/**
 * Explicit demo provider. Its output is always marked DEMO and cannot be
 * mistaken for a live public-transit or taxi quote.
 */
export const demoTransportProvider: TransportSearchProvider = {
  name: "Demo Travel",
  async search(input) {
    const destination = input.destination;
    const options = [
      {
        id: "demo-transport-1",
        mode: "airport_transfer" as const,
        route: `${input.origin} → ${destination}`,
        durationMinutes: 35,
        price: 35,
        currency: "EUR",
        instructions: "Bezpośredni transfer z lotniska do wskazanego miejsca.",
        source: "DEMO" as const,
        provider: "Demo Travel",
      },
      {
        id: "demo-transport-2",
        mode: "public_transport" as const,
        route: `${input.origin} → ${destination}`,
        durationMinutes: 52,
        price: 6,
        currency: "EUR",
        instructions: "Połączenie miejskie z jedną przesiadką.",
        source: "DEMO" as const,
        provider: "Demo Travel",
      },
      {
        id: "demo-transport-3",
        mode: "taxi" as const,
        route: `${input.origin} → ${destination}`,
        durationMinutes: 27,
        price: 42,
        currency: "EUR",
        instructions: "Szacunkowy przejazd bezpośredni.",
        source: "DEMO" as const,
        provider: "Demo Travel",
      },
    ].filter((option) => input.mode === "any" || option.mode === input.mode);
    return TransportSearchResponse.parse({
      options,
      source: "DEMO",
      searchedAt: new Date(),
      query: input,
    });
  },
};

export function getTransportProvider(): TransportSearchProvider {
  return demoTransportProvider;
}

export async function searchTransport(
  input: TransportSearchInput,
): Promise<TransportSearchResponse> {
  return getTransportProvider().search(SearchTransportInput.parse(input));
}