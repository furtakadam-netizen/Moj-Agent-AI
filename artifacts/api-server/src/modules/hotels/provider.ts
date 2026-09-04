import { z } from "zod";

export const SearchHotelsInput = z
  .object({
    destination: z.string().trim().min(2).max(80),
    checkIn: z.coerce.date(),
    checkOut: z.coerce.date(),
    adults: z.number().int().min(1).max(9),
    rooms: z.number().int().min(1).max(4),
  })
  .superRefine((value, context) => {
    if (value.checkOut <= value.checkIn) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["checkOut"],
        message: "checkOut must be after checkIn",
      });
    }
    const nights = Math.round(
      (value.checkOut.getTime() - value.checkIn.getTime()) / 86_400_000,
    );
    if (nights > 30) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["checkOut"],
        message: "Stay cannot exceed 30 nights",
      });
    }
  });

export const HotelOffer = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  area: z.string().min(1),
  stars: z.number().int().min(1).max(5),
  reviewScore: z.number().min(0).max(10),
  nightlyPrice: z.number().nonnegative(),
  totalPrice: z.number().nonnegative(),
  currency: z.string().length(3),
  source: z.enum(["LIVE", "DEMO"]),
  provider: z.string().min(1),
});

export const HotelSearchResponse = z.object({
  hotels: z.array(HotelOffer),
  source: z.enum(["LIVE", "DEMO"]),
  searchedAt: z.coerce.date(),
  query: SearchHotelsInput,
});

export type HotelSearchInput = z.infer<typeof SearchHotelsInput>;
export type HotelSearchResponse = z.infer<typeof HotelSearchResponse>;

export interface HotelSearchProvider {
  readonly name: string;
  search(input: HotelSearchInput): Promise<HotelSearchResponse>;
}

function nightsBetween(input: HotelSearchInput): number {
  return Math.max(
    1,
    Math.round(
      (input.checkOut.getTime() - input.checkIn.getTime()) / 86_400_000,
    ),
  );
}

/**
 * Explicitly non-live provider used until a hotel API is connected.
 * The Tool Registry depends on the provider contract, not on these demo rows.
 */
export const demoHotelsProvider: HotelSearchProvider = {
  name: "Demo Travel",
  async search(input) {
    const nights = nightsBetween(input);
    const destination = input.destination;
    const base = destination.toUpperCase() === "BCN" ? 118 : 104;
    const hotels = [
      {
        id: "demo-hotel-1",
        name: "Casa Central",
        area: "centrum",
        stars: 4,
        reviewScore: 8.8,
        nightlyPrice: base,
        totalPrice: base * nights,
        currency: "EUR",
        source: "DEMO" as const,
        provider: "Demo Travel",
      },
      {
        id: "demo-hotel-2",
        name: "Plaça Stay",
        area: "Eixample",
        stars: 3,
        reviewScore: 8.4,
        nightlyPrice: base - 21,
        totalPrice: (base - 21) * nights,
        currency: "EUR",
        source: "DEMO" as const,
        provider: "Demo Travel",
      },
      {
        id: "demo-hotel-3",
        name: "Harbor Rooms",
        area: "Barceloneta",
        stars: 4,
        reviewScore: 8.1,
        nightlyPrice: base + 32,
        totalPrice: (base + 32) * nights,
        currency: "EUR",
        source: "DEMO" as const,
        provider: "Demo Travel",
      },
    ];
    return HotelSearchResponse.parse({
      hotels,
      source: "DEMO",
      searchedAt: new Date(),
      query: input,
    });
  },
};

export function getHotelsProvider(): HotelSearchProvider {
  return demoHotelsProvider;
}

export async function searchHotels(
  input: HotelSearchInput,
): Promise<HotelSearchResponse> {
  return getHotelsProvider().search(SearchHotelsInput.parse(input));
}