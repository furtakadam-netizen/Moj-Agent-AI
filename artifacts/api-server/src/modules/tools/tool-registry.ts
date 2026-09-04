import {
  SearchFlightsBody,
  SearchFlightsResponse,
  type FlightSearchInput,
  type FlightSearchResponse,
} from "@workspace/api-zod";
import { searchFlightOffers } from "../flights/amadeus";

export interface ToolExecutionContext {
  idempotencyKey: string;
  attempt: number;
  executionToken: string;
  planId: string;
  stepId: string;
}

export interface RuntimeSchema<T> {
  parse(value: unknown): T;
  safeParse(
    value: unknown,
  ):
    | { success: true; data: T }
    | { success: false; error: unknown };
}

export interface RegisteredTool<I, O> {
  name: string;
  description: string;
  inputSchema: RuntimeSchema<I>;
  outputSchema: RuntimeSchema<O>;
  requiresHumanGateway: boolean;
  retryableOnVerificationFailure?: boolean;
  idempotent?: boolean;
  policyAction: string;
  execute(input: I, context: ToolExecutionContext): Promise<O>;
}

const flightsSearch: RegisteredTool<
  FlightSearchInput,
  FlightSearchResponse
> = {
  name: "flights.search",
  description: "Wyszukuje i sortuje oferty lotów dla podanej trasy i daty.",
  inputSchema: SearchFlightsBody,
  outputSchema: SearchFlightsResponse,
  requiresHumanGateway: false,
  idempotent: true,
  policyAction: "flights.search",
  execute: (input) => searchFlightOffers(input),
};

const tools = new Map<string, RegisteredTool<unknown, unknown>>([
  [flightsSearch.name, flightsSearch as RegisteredTool<unknown, unknown>],
]);

export function getRegisteredTool(
  name: string,
): RegisteredTool<unknown, unknown> | undefined {
  return tools.get(name);
}

export function listRegisteredTools(): Array<
  Pick<
    RegisteredTool<unknown, unknown>,
    "name" | "description" | "requiresHumanGateway" | "policyAction"
  >
> {
  return [...tools.values()].map(
    ({ name, description, requiresHumanGateway, policyAction }) => ({
      name,
      description,
      requiresHumanGateway,
      policyAction,
    }),
  );
}

export function registerToolForTests(
  tool: RegisteredTool<unknown, unknown>,
): () => void {
  if (tools.has(tool.name)) throw new Error(`Tool already registered: ${tool.name}`);
  tools.set(tool.name, tool);
  return () => tools.delete(tool.name);
}