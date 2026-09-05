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
  goal: string;
  context?: unknown;
  constraints?: string[];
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
