import {
  type AgentMessageResponse,
  type MemoryContext,
} from "@workspace/api-zod";
import { generateGeneralReply } from "../ai/provider";
import { searchFlightOffers } from "../flights/amadeus";
import { formatDateForUser, parseFlightRequest } from "../travel/parser";

function isTravelIntent(message: string): boolean {
  return /\b(lot|loty|samolot|samoloty|bilet|bilety|wylot|połączen|podróż|podróży|hotel|pociąg|autobus)\w*/i.test(
    message,
  );
}

function memoryCount(memory: MemoryContext): number {
  return (
    memory.recentMessages.length +
    memory.relevantNotes.length +
    memory.preferences.length +
    memory.projects.length
  );
}

export async function handleAgentMessage(
  message: string,
  memory: MemoryContext,
): Promise<AgentMessageResponse> {
  const intent = isTravelIntent(message) ? "travel_search" : "general";
  if (intent === "travel_search") {
    const query = parseFlightRequest(message);
    if (!query) {
      return {
        reply:
          "Mogę wyszukać loty. Podaj trasę, datę i liczbę osób, na przykład: „Lot z Warszawy do Amsterdamu 18.09.2026 dla 2 osób”.",
        intent,
        toolResults: [],
        memoryUsed: memoryCount(memory),
        memoryPolicy: "Użyto tylko wybranego kontekstu z urządzenia",
      };
    }

    const result = await searchFlightOffers(query);
    const isLive = result.source === "LIVE_API_OFFER";
    return {
      reply: isLive
        ? `Znalazłem ${result.offers.length} ofert z Amadeus na ${formatDateForUser(query.departureDate)}. Posortowałem je od najtańszej.`
        : `Przygotowałem ${result.offers.length} przykładowe oferty na ${formatDateForUser(query.departureDate)}. Po dodaniu kluczy Amadeus pojawią się wyniki LIVE_API_OFFER.`,
      intent,
      toolResults: [
        {
          tool: "flights.search",
          label: "Wyszukiwanie lotów",
          status: isLive ? "completed" : "demo",
          summary: isLive
            ? "Oferty pobrane z Amadeus Flight Offers Search API"
            : "Wyniki demonstracyjne — integracja Amadeus jest gotowa",
          data: {
            offers: result.offers,
            source: result.source,
            query: result.query,
          },
        },
      ],
      memoryUsed: memoryCount(memory),
      memoryPolicy: "Użyto tylko wybranego kontekstu z urządzenia",
    };
  }

  const aiReply = await generateGeneralReply(message, memory);
  return {
    reply:
      aiReply ??
      "Jestem gotowy. Mogę pomóc zaplanować podróż, wyszukać loty albo uporządkować zadanie. Twoja pamięć pozostaje na tym urządzeniu — wybieram tylko potrzebny fragment.",
    intent: "general",
    toolResults: [],
    memoryUsed: memoryCount(memory),
    memoryPolicy: "Użyto tylko wybranego kontekstu z urządzenia",
  };
}