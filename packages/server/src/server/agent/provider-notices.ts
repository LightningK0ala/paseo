import type { AgentProviderNotice } from "./agent-sdk-types.js";

export const MODE_APPLIES_NEXT_TURN_NOTICE: AgentProviderNotice = {
  type: "warning",
  message: "Permission mode applies next turn",
};

export const THINKING_APPLIES_NEXT_TURN_NOTICE: AgentProviderNotice = {
  type: "warning",
  message: "Thinking level applies next turn",
};

export const FULL_ACCESS_APPROVES_CURRENT_TURN_NOTICE: AgentProviderNotice = {
  type: "info",
  message: "Full Access: approval prompts in this turn are approved automatically",
};
