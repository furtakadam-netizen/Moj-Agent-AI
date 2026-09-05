export type ExecutionRequest = {
  id: string;
  capability: string;
  action: string;
  input: unknown;
};

export type ExecutionResult =
  | {
      status: "completed";
      output: unknown;
      evidence?: unknown;
    }
  | {
      status: "failed";
      error: string;
      retryable: boolean;
    }
  | {
      status: "human_required";
      reason: string;
      requestedAction: string;
    }
  | {
      status: "unavailable";
      error: "CAPABILITY_UNAVAILABLE";
      capability: string;
      providerId?: string;
    };

export type MemoryEntry = {
  id: string;
  scope: "user" | "project" | "task" | "capability" | "lesson";
  content: string;
  source: {
    type: "user" | "tool" | "agent" | "human_action" | "external_model";
    reference?: string;
  };
  confidence: number;
  status: "active" | "stale" | "superseded" | "rejected";
};

export type AgentLesson = {
  situation: string;
  failure: string;
  correction: string;
  appliesWhen: string[];
  evidenceRefs: string[];
  version: number;
  confidence: number;
};

export type ModelConsultRequest = {
  id: string;
  task: string;
  goal: string;
  context?: unknown;
  constraints?: string[];
  responseContract?: string;
  evidence?: unknown;
  budget?: {
    timeoutMs?: number;
    maxTokens?: number;
  };
};

export type ModelConsultResult =
  | {
      status: "completed";
      output: unknown;
      evidence?: unknown;
    }
  | {
      status: "failed";
      error: string;
      retryable: boolean;
    };

export interface ExternalModelProvider {
  consult(request: ModelConsultRequest): Promise<ModelConsultResult>;
}
