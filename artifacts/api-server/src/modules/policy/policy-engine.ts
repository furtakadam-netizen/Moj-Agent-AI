export type PolicyDecision = "allow" | "deny" | "approval";

const policyGrants = new WeakSet<object>();

export interface PolicyGrant {
  readonly actionName: string;
}

export type PolicyEvaluation =
  | { decision: "allow"; grant: PolicyGrant }
  | { decision: "deny"; reason: string }
  | { decision: "approval"; reason: string };

const ACTION_POLICIES: Readonly<Record<string, PolicyDecision>> = {
  "agent.message": "allow",
  "flights.search": "allow",
  "hotels.search": "allow",
  "transport.search": "allow",
  "web.search": "allow",
  "web.fetch": "allow",
  "local.echo": "allow",
  "local.system_info": "allow",
  "local.files.list": "allow",
  "local.files.read": "allow",
  "local.files.write": "approval",
  "local.clipboard.read": "allow",
  "local.clipboard.write": "approval",
  "local.notification": "allow",
  "plan.synthesis": "allow",
  "plan.decision": "allow",
  "model.consultMany": "allow",
  "plan.human.review": "allow",
  "plan.human.action": "allow",
  "human.decision": "allow",
  "human.action.result": "allow",
};

export function evaluateActionPolicy(actionName: string): PolicyEvaluation {
  const decision = ACTION_POLICIES[actionName] ?? "deny";

  if (decision === "deny") {
    return { decision, reason: "Brak jawnej zgody polityki dla tej akcji." };
  }
  if (decision === "approval") {
    return { decision, reason: "Ta akcja wymaga zatwierdzenia." };
  }

  const grant: PolicyGrant = Object.freeze({ actionName });
  policyGrants.add(grant);
  return { decision, grant };
}

export function isValidPolicyGrant(
  grant: PolicyGrant,
  actionName: string,
): boolean {
  return policyGrants.has(grant) && grant.actionName === actionName;
}

export function grantActionAfterHumanApproval(
  actionName: string,
  decision: string,
): PolicyGrant | null {
  if (
    !["APPROVE", "APPROVE_ONCE", "APPROVE_FOR_TASK"].includes(decision) ||
    ACTION_POLICIES[actionName] !== "approval"
  ) {
    return null;
  }
  const grant: PolicyGrant = Object.freeze({ actionName });
  policyGrants.add(grant);
  return grant;
}