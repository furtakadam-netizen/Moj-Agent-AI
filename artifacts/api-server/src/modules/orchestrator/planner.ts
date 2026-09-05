import type {
  FlightSearchInput,
  MemoryContext,
} from "@workspace/api-zod";
import { parseFlightRequest } from "../travel/parser";
import { getRegisteredTool } from "../tools/tool-registry";
import { exactUrlSourceConstraint } from "./research-source-constraint";

export type PlanInputExpression =
  | { kind: "literal"; value: unknown }
  | { kind: "user_request" }
  | { kind: "memory_context" }
  | { kind: "step_result"; sequence: number; path?: string }
  | { [key: string]: PlanInputExpression }
  | PlanInputExpression[];

export interface PlanStepDraft {
  sequence: number;
  stepType: "tool" | "synthesis";
  toolName: string;
  input: PlanInputExpression;
  dependencies: number[];
}

export interface PlanDraft {
  version: number;
  steps: PlanStepDraft[];
}

const MAX_WEB_SEARCH_QUERY_LENGTH = 200;
export const RESEARCH_CONTINUATION_TOOL = "research.continue";

export function toWebSearchQuery(request: string): string {
  const normalized = request.trim();
  if (normalized.length <= MAX_WEB_SEARCH_QUERY_LENGTH) return normalized;
  return `${normalized.slice(0, MAX_WEB_SEARCH_QUERY_LENGTH - 3)}...`;
}

export function isWebResearchRequest(request: string): boolean {
  if (exactUrlSourceConstraint(request)) return true;
  const normalizedRequest = request.normalize("NFD").replace(/\p{M}/gu, "");
  const asksToResearch =
    /\b(znajd\w*|znalezien\w*|wyszuk\w*|sprawdz\w*|porown\w*|research|find|search|compare|look up)\b/i.test(
      normalizedRequest,
    );
  const needsCurrentSources =
    /\b(aktual\w*|obecn\w*|teraz|dzisiaj|online|internet\w*|cen\w*|dostęp\w*|ofert\w*|źródł\w*|produkt\w*|model\w*|research|current|today|now|latest|price\w*|availab\w*|source\w*)\b/i.test(
      normalizedRequest,
    );
  return asksToResearch && needsCurrentSources;
}

export function createPlanDraft(
  originalRequest: string,
  _memory: MemoryContext,
): PlanDraft {
  const flightQuery = parseFlightRequest(originalRequest);
  if (flightQuery) {
    return {
      version: 1,
      steps: [
        {
          sequence: 1,
          stepType: "tool",
          toolName: "flights.search",
          input: { kind: "literal", value: flightQuery },
          dependencies: [],
        },
        {
          sequence: 2,
          stepType: "tool",
          toolName: RESEARCH_CONTINUATION_TOOL,
          input: { kind: "literal", value: {} },
          dependencies: [1],
        },
      ],
    };
  }

  if (isWebResearchRequest(originalRequest)) {
    const sourceConstraint = exactUrlSourceConstraint(originalRequest);
    if (sourceConstraint) {
      return {
        version: 1,
        steps: [
          {
            sequence: 1,
            stepType: "tool",
            toolName: "web.fetch",
            input: {
              kind: "literal",
              value: { url: sourceConstraint.url },
            },
            dependencies: [],
          },
          {
            sequence: 2,
            stepType: "tool",
            toolName: RESEARCH_CONTINUATION_TOOL,
            input: { kind: "literal", value: {} },
            dependencies: [1],
          },
        ],
      };
    }
    return {
      version: 1,
      steps: [
        {
          sequence: 1,
          stepType: "tool",
          toolName: "web.search",
          input: {
            kind: "literal",
            value: { query: toWebSearchQuery(originalRequest), maxResults: 8 },
          },
          dependencies: [],
        },
        {
          sequence: 2,
          stepType: "tool",
          toolName: RESEARCH_CONTINUATION_TOOL,
          input: { kind: "literal", value: {} },
          dependencies: [1],
        },
      ],
    };
  }

  return {
    version: 1,
    steps: [
      {
        sequence: 1,
        stepType: "synthesis",
        toolName: "final.synthesis",
        input: {
          request: { kind: "user_request" },
          memory: { kind: "memory_context" },
          results: [],
        },
        dependencies: [],
      },
    ],
  };
}

export function validatePlanDraft(draft: PlanDraft): void {
  if (!Number.isInteger(draft.version) || draft.version < 1) {
    throw new Error("Plan version must be a positive integer");
  }
  const sequences = new Set<number>();
  for (const step of draft.steps) {
    if (sequences.has(step.sequence)) {
      throw new Error(`Duplicate plan step sequence: ${step.sequence}`);
    }
    sequences.add(step.sequence);
    if (!Number.isInteger(step.sequence) || step.sequence < 1) {
      throw new Error("Plan step sequence must be a positive integer");
    }
    for (const dependency of step.dependencies) {
      if (dependency >= step.sequence || !sequences.has(dependency)) {
        throw new Error(`Invalid dependency for step ${step.sequence}`);
      }
    }
    if (step.stepType === "tool") {
      if (step.toolName === RESEARCH_CONTINUATION_TOOL) continue;
      const tool = getRegisteredTool(step.toolName);
      if (!tool) throw new Error(`Unknown tool: ${step.toolName}`);
      const literal = step.input;
      if (
        typeof literal === "object" &&
        literal !== null &&
        !Array.isArray(literal) &&
        literal.kind === "literal"
      ) {
        const parsed = tool.inputSchema.safeParse(literal.value);
        if (!parsed.success) {
          throw new Error(`Invalid input for tool ${step.toolName}`);
        }
      }
    }
  }
}

export function resolvePlanInput(
  expression: PlanInputExpression,
  context: {
    originalRequest: string;
    memory: MemoryContext;
    results: Map<number, unknown>;
  },
): unknown {
  if (Array.isArray(expression)) {
    return expression.map((item) => resolvePlanInput(item, context));
  }
  if (typeof expression !== "object" || expression === null) {
    return expression;
  }
  if ("kind" in expression && typeof expression.kind === "string") {
    if (expression.kind === "literal") return expression.value;
    if (expression.kind === "user_request") return context.originalRequest;
    if (expression.kind === "memory_context") return context.memory;
    if (expression.kind === "step_result") {
      const value = context.results.get(expression.sequence);
      if (expression.path === undefined) return value;
      return expression.path.split(".").reduce<unknown>((current, key) => {
        if (current === null || typeof current !== "object") return undefined;
        return (current as Record<string, unknown>)[key];
      }, value);
    }
  }
  return Object.fromEntries(
    Object.entries(expression).map(([key, value]) => [
      key,
      resolvePlanInput(value, context),
    ]),
  );
}

export function asFlightSearchInput(value: unknown): FlightSearchInput {
  const parsed = getRegisteredTool("flights.search")?.inputSchema.safeParse(value);
  if (!parsed?.success) throw new Error("Invalid flights.search input");
  return parsed.data as FlightSearchInput;
}