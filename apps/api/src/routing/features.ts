/**
 * Deterministic request feature extraction (Stage 2, ADR-0008 D1).
 *
 * Pure function over the validated request + resolved policy: bounded local
 * text inspection, no I/O, no logging, no persistence. Same inputs always
 * produce the same features.
 */
import type { ChatCompletionRequest } from "@ai-smart-router/shared";
import {
  effectiveRisk,
  resolveTaskClass,
  type PolicyDocument,
  type RiskClass,
  type TaskClass,
} from "./policy";

export interface RequestFeatures {
  endpoint: "chat";
  modality: "text";
  /** Any tool definition/choice or tool-role exchange is present. */
  tools: boolean;
  structuredOutput: boolean;
  /** Approximate prompt size in tokens (chars/4). */
  approxContextTokens: number;
  /** Requested/estimated completion size in tokens. */
  approxOutputTokens: number;
  /** Conversation depth approximation: number of messages. */
  sessionDepth: number;
  taskClass: TaskClass;
  taskSubtype: TaskSubtype;
  /** Where the task/subtype came from: caller metadata, local taxonomy, or the decision model. */
  classifierSource: "caller" | "local" | "decision-model";
  classifierConfidence: number;
  riskClass: RiskClass;
  /** Metadata-only task complexity estimate in [0,1], using bounded local signals. */
  complexityScore: number;
  /** Effective caller floor; project policy remains the lower bound. */
  qualityFloor: number | null;
  /** Hard expected route cost ceiling. */
  maxCostMicrousd: number | null;
  /** Personalization or tenant-private context detected deterministically. */
  personalized: boolean;
  deterministic: boolean;
  deadlineMs: number;
  deadlineExplicit: boolean;
  streaming: boolean;
}

export type ComplexityBand = "efficient" | "balanced" | "frontier";
export const TASK_SUBTYPES = [
  "caller-declared",
  "agent-tool-use",
  "code-debugging",
  "code-review",
  "code-refactor",
  "code-architecture",
  "code-generation",
  "ui-implementation",
  "data-extraction",
  "classification",
  "retrieval-qa",
  "research-synthesis",
  "math-reasoning",
  "long-horizon-planning",
  "summarization",
  "translation",
  "creative-writing",
  "customer-support",
  "general-qa",
  "general-generation",
  "unknown",
] as const;
export type TaskSubtype = (typeof TASK_SUBTYPES)[number];

export interface TaskProfile {
  taskClass: TaskClass;
  subtype: TaskSubtype;
  confidence: number;
  complexityBoost: number;
}

const MAX_CLASSIFIER_CHARS = 8_192;
const CLASSIFICATION_RE = /\b(classif(?:y|ication)|categor(?:y|ize|ization)|sentiment|label (?:this|each)|one of these labels)\b/i;
const EXTRACTION_RE = /\b(extract|parse|fields? from|return (?:valid )?json|json schema|structured data)\b/i;
const CODE_RE = /\b(code|coding|implement|function|class|method|typescript|javascript|python|rust|golang|sql|regex|bug|debug|refactor|compile|test suite|pull request)\b/i;
const RAG_RE = /\b(according to (?:the )?(?:context|documents?)|provided (?:context|documents?)|knowledge base|citations?|sources?)\b/i;
const SUPPORT_RE = /\b(customer support|support ticket|refund|subscription|billing issue|account issue)\b/i;
const HARD_REASONING_RE = /\b(architecture|root cause|security audit|threat model|prove|theorem|formal verification|multi-step|trade-?offs?|research plan|migration plan|incident analysis)\b/i;
const MULTI_ARTIFACT_RE = /\b(end[- ]to[- ]end|production[- ]ready|multiple (?:files|services|agents)|across (?:the )?(?:stack|codebase|repository)|implement all|full parity|rollout plan)\b/i;
const CONSTRAINT_RE = /\b(must|must not|should|constraint|requirement|acceptance criteria|backward compatible|without (?:breaking|changing))\b/gi;
const DEBUG_RE = /\b(debug|bug|regression|stack trace|exception|root cause|failing tests?|broken)\b/i;
const REVIEW_RE = /\b(code review|review (?:this|the) (?:diff|pull request|pr)|security audit|audit (?:this|the) code)\b/i;
const REFACTOR_RE = /\b(refactor|restructure|clean up|technical debt|extract (?:a )?(?:class|module|function))\b/i;
const ARCHITECTURE_RE = /\b(architecture|system design|migration plan|technical design|adr|scalab(?:le|ility))\b/i;
const UI_RE = /\b(ui|ux|frontend|front-end|component|react|vue|svelte|angular|tailwind|css|html|layout|responsive|button|modal|dropdown|navbar|form|animation|transition|dark mode|design system|figma|landing page|hero section|accessible|aria)\b/i;
const RESEARCH_RE = /\b(research|compare sources|literature review|market analysis|competitive analysis|with citations?)\b/i;
const MATH_RE = /\b(equation|calculate|derive|integral|probability|statistics|algebra|geometry|mathematical proof)\b/i;
const PLANNING_RE = /\b(multi-step|long-horizon|rollout plan|project plan|implementation plan|coordinate (?:agents|services))\b/i;
const SUMMARY_RE = /\b(summar(?:y|ize|ise)|tl;?dr|key takeaways|condense)\b/i;
const TRANSLATION_RE = /\b(translate|translation|locali[sz]e|in (?:french|spanish|german|chinese|japanese|korean))\b/i;
const CREATIVE_RE = /\b(story|poem|screenplay|creative writing|brand voice|tagline|marketing copy)\b/i;
const QA_RE = /^(?:who|what|when|where|why|how|can|does|is|are)\b/i;

const TASK_COMPLEXITY: Readonly<Record<TaskClass, number>> = {
  "structured-extraction": 0.2,
  classification: 0.1,
  "code-generation": 0.65,
  "tool-agent": 0.8,
  rag: 0.55,
  support: 0.35,
  "general-generation": 0.3,
  unknown: 0.85,
};

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

/**
 * Fill only missing task metadata using a bounded, in-process classifier.
 * The text is never returned, persisted, logged, or sent to another model.
 * Ambiguous long prompts stay `unknown`, which preserves the safe frontier path.
 */
export function inferTaskClass(input: {
  text: string;
  tools: boolean;
  structuredOutput: boolean;
}): TaskClass {
  return classifyTaskProfile(input).taskClass;
}

/** Bounded local taxonomy. No network, storage, model call, or returned text. */
export function classifyTaskProfile(input: {
  text: string;
  tools: boolean;
  structuredOutput: boolean;
}): TaskProfile {
  if (input.tools) return { taskClass: "tool-agent", subtype: "agent-tool-use", confidence: 1, complexityBoost: 0.3 };
  const text = input.text.slice(-MAX_CLASSIFIER_CHARS);
  if (CLASSIFICATION_RE.test(text)) return { taskClass: "classification", subtype: "classification", confidence: 0.94, complexityBoost: 0 };
  if (EXTRACTION_RE.test(text) || input.structuredOutput) return { taskClass: "structured-extraction", subtype: "data-extraction", confidence: 0.92, complexityBoost: 0 };
  if (ARCHITECTURE_RE.test(text)) return { taskClass: "code-generation", subtype: "code-architecture", confidence: 0.88, complexityBoost: 0.3 };
  if (CODE_RE.test(text)) {
    if (DEBUG_RE.test(text)) return { taskClass: "code-generation", subtype: "code-debugging", confidence: 0.9, complexityBoost: 0.2 };
    if (REVIEW_RE.test(text)) return { taskClass: "code-generation", subtype: "code-review", confidence: 0.9, complexityBoost: 0.15 };
    if (REFACTOR_RE.test(text)) return { taskClass: "code-generation", subtype: "code-refactor", confidence: 0.88, complexityBoost: 0.12 };
    if (UI_RE.test(text)) return { taskClass: "code-generation", subtype: "ui-implementation", confidence: 0.86, complexityBoost: 0.05 };
    return { taskClass: "code-generation", subtype: "code-generation", confidence: 0.82, complexityBoost: 0.08 };
  }
  if (UI_RE.test(text)) return { taskClass: "general-generation", subtype: "ui-implementation", confidence: 0.8, complexityBoost: 0 };
  if (RESEARCH_RE.test(text)) return { taskClass: "rag", subtype: "research-synthesis", confidence: 0.86, complexityBoost: 0.35 };
  if (RAG_RE.test(text)) return { taskClass: "rag", subtype: "retrieval-qa", confidence: 0.9, complexityBoost: 0.08 };
  if (SUPPORT_RE.test(text)) return { taskClass: "support", subtype: "customer-support", confidence: 0.9, complexityBoost: 0 };
  if (MATH_RE.test(text)) return { taskClass: "general-generation", subtype: "math-reasoning", confidence: 0.86, complexityBoost: 0.35 };
  if (PLANNING_RE.test(text)) return { taskClass: "general-generation", subtype: "long-horizon-planning", confidence: 0.84, complexityBoost: 0.35 };
  if (SUMMARY_RE.test(text)) return { taskClass: "general-generation", subtype: "summarization", confidence: 0.88, complexityBoost: -0.08 };
  if (TRANSLATION_RE.test(text)) return { taskClass: "general-generation", subtype: "translation", confidence: 0.88, complexityBoost: -0.08 };
  if (CREATIVE_RE.test(text)) return { taskClass: "general-generation", subtype: "creative-writing", confidence: 0.84, complexityBoost: 0.08 };
  if (QA_RE.test(text.trim())) return { taskClass: "general-generation", subtype: "general-qa", confidence: 0.7, complexityBoost: 0 };
  if (text.length <= 4_096) return { taskClass: "general-generation", subtype: "general-generation", confidence: 0.55, complexityBoost: 0 };
  return { taskClass: "unknown", subtype: "unknown", confidence: 0.2, complexityBoost: 0.25 };
}

/** Local semantic difficulty signal. It changes model tier, never policy eligibility. */
export function semanticComplexityBoost(text: string): number {
  const bounded = text.slice(-MAX_CLASSIFIER_CHARS);
  let boost = HARD_REASONING_RE.test(bounded) ? 0.45 : 0;
  if (MULTI_ARTIFACT_RE.test(bounded)) boost += 0.2;
  const listItems = bounded.match(/(?:^|\n)\s*(?:[-*]|\d+[.)])\s/g)?.length ?? 0;
  if (listItems >= 4) boost += 0.1;
  const constraints = bounded.match(CONSTRAINT_RE)?.length ?? 0;
  if (constraints >= 3) boost += 0.1;
  const codeFences = bounded.match(/```/g)?.length ?? 0;
  if (codeFences >= 4) boost += 0.1;
  if (bounded.length >= 6_000) boost += 0.1;
  return boost;
}

/** Stable bands used by auto:balance to select its scoring posture. */
export function complexityBand(score: number): ComplexityBand {
  if (score <= 0.35) return "efficient";
  if (score >= 0.75) return "frontier";
  return "balanced";
}

/**
 * Privacy-preserving complexity estimate. Call-site supplies bounded local
 * semantic signals; raw prompt meaning/content never leaves the process.
 */
export function estimateComplexity(input: {
  taskClass: TaskClass;
  riskClass: RiskClass;
  tools: boolean;
  structuredOutput: boolean;
  approxContextTokens: number;
  approxOutputTokens: number;
  sessionDepth: number;
  semanticBoost?: number;
}): number {
  let score = TASK_COMPLEXITY[input.taskClass] + (input.semanticBoost ?? 0);
  if (input.approxContextTokens >= 32_768) score += 0.15;
  else if (input.approxContextTokens >= 8_192) score += 0.08;
  if (input.approxOutputTokens >= 8_192) score += 0.1;
  else if (input.approxOutputTokens >= 4_096) score += 0.05;
  if (input.sessionDepth >= 24) score += 0.1;
  else if (input.sessionDepth >= 12) score += 0.05;
  if (input.structuredOutput) score += 0.04;
  if (input.riskClass === "medium") score += 0.05;
  if (input.riskClass === "high") score = Math.max(0.85, score + 0.1);
  if (input.tools) score = Math.max(0.85, score + 0.1);
  return Math.round(clamp01(score) * 100) / 100;
}

function applyComplexityHint(
  score: number,
  hint: "auto" | "simple" | "standard" | "complex" | undefined,
  riskClass: RiskClass,
  tools: boolean,
): number {
  const hinted = hint === "simple" ? 0.2 : hint === "standard" ? 0.55 : hint === "complex" ? 0.9 : score;
  // Caller hints tune model utility, but cannot downgrade consequential or
  // side-effecting traffic out of the conservative frontier band.
  return riskClass === "high" || tools ? Math.max(0.85, hinted) : hinted;
}

export interface FeatureInputs {
  request: ChatCompletionRequest;
  policy: PolicyDocument;
  /** Router total-timeout budget before the caller deadline is applied. */
  routerTotalTimeoutMs: number;
}

/** chars/4 is the classic deterministic token approximation. */
export function approxTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function extractFeatures(inputs: FeatureInputs): RequestFeatures {
  const { request, policy, routerTotalTimeoutMs } = inputs;
  let contentChars = 0;
  let classifierText = "";
  for (const message of request.messages) {
    if (typeof message.content === "string") {
      contentChars += message.content.length;
      if (message.role === "user") classifierText += `\n${message.content}`;
    }
  }

  const requestedOutput =
    request.max_tokens ?? request.max_completion_tokens ?? policy.approxOutputTokensDefault;

  const usesTools =
    request.tools !== undefined ||
    request.tool_choice !== undefined ||
    request.messages.some((message) => {
      if (message.role === "tool") return true;
      return message.role === "assistant" && message.tool_calls !== undefined;
    });

  const declaredTask = request.router?.task;
  const resolvedTask = resolveTaskClass(declaredTask);
  const localProfile = classifyTaskProfile({ text: classifierText, tools: usesTools, structuredOutput: request.response_format !== undefined });
  const taskClass = declaredTask === undefined ? localProfile.taskClass : resolvedTask;
  const taskSubtype: TaskSubtype = declaredTask === undefined ? localProfile.subtype : "caller-declared";
  const callerRisk = request.router?.risk;
  const riskClass = effectiveRisk(taskClass, callerRisk, policy);

  const approxContextTokens = Math.ceil(contentChars / 4);
  const structuredOutput = request.response_format !== undefined;
  const sessionDepth = request.messages.length;
  const inferredComplexity = estimateComplexity({
    taskClass,
    riskClass,
    tools: usesTools,
    structuredOutput,
    approxContextTokens,
    approxOutputTokens: requestedOutput,
    sessionDepth,
    semanticBoost: declaredTask === undefined
      ? semanticComplexityBoost(classifierText) + localProfile.complexityBoost
      : 0,
  });
  const complexityScore = applyComplexityHint(
    inferredComplexity,
    request.router?.complexity,
    riskClass,
    usesTools,
  );

  return {
    endpoint: "chat",
    modality: "text",
    tools: usesTools,
    structuredOutput,
    approxContextTokens,
    approxOutputTokens: requestedOutput,
    sessionDepth,
    taskClass,
    taskSubtype,
    classifierSource: declaredTask === undefined ? "local" : "caller",
    classifierConfidence: declaredTask === undefined ? localProfile.confidence : 1,
    riskClass,
    complexityScore,
    qualityFloor: request.router?.quality_floor ?? null,
    maxCostMicrousd: request.router?.max_cost_microusd ?? null,
    // `user` is an explicit personalization signal; rag/support carry
    // tenant-private retrieved context by construction (ADR-0008 D1).
    personalized: request.user !== undefined || taskClass === "rag" || taskClass === "support",
    // Unset temperature means the provider default (~1): treat as
    // non-deterministic — this only ever tightens cache eligibility.
    deterministic: request.temperature === 0 || request.seed !== undefined,
    deadlineMs: request.router?.deadline_ms !== undefined
      ? Math.min(request.router.deadline_ms, routerTotalTimeoutMs)
      : routerTotalTimeoutMs,
    deadlineExplicit: request.router?.deadline_ms !== undefined,
    streaming: request.stream === true,
  };
}
