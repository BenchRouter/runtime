// CAT-006 / SERVE-008: planning and serving use the same bounded Chat-to-decision contract. Two wires
// carry it: OpenRouter SystemOne (Jev, Clef) and Google's Decisions API (gemini-decision-1). Both take
// the same questions and answer shapes; they differ in how the conversation and usage are written.
import {
  isJsonFiniteNumber, isJsonObject, isJsonString, type JsonObject, type JsonValue
} from "./json-parse-contracts";

export const DECISION_ADAPTER_ID = "decision_lowering";
export const DECISION_LOWERABLE_FEATURE = "decision_lowerable_schema";
export const DECISION_MAX_PAYLOAD_UTF8_BYTES = 16_384;
export const DECISION_UNSUPPORTED_CONTROL_KEYS = [
  "tools", "tool_choice", "stop_sequences", "include", "functions", "function_call", "audio", "modalities"
] as const;

const ROOT_KEYS = ["type", "title", "description", "properties", "required", "additionalProperties"];
const FIELD_KEYS = ["type", "title", "description"];
const STRING_KEYS = [...FIELD_KEYS, "enum"];
const INTEGER_KEYS = [...FIELD_KEYS, "minimum", "maximum"];
const ROLES = ["system", "developer", "user", "assistant"];

function onlyKeys(object: JsonObject, keys: readonly string[]): boolean {
  return Object.keys(object).every(key => keys.includes(key));
}

function validAnnotations(object: JsonObject): boolean {
  return (object.title === undefined || isJsonString(object.title)) &&
    (object.description === undefined || isJsonString(object.description));
}

function containsCacheControl(value: JsonValue): boolean {
  const pending = [value];
  while (pending.length > 0) {
    const next = pending.pop();
    if (Array.isArray(next)) {
      for (const item of next) pending.push(item);
    } else if (next !== undefined && isJsonObject(next)) {
      if (Object.hasOwn(next, "cache_control")) return true;
      for (const item of Object.values(next)) pending.push(item);
    }
  }
  return false;
}

function decisionState(messages: JsonValue): JsonObject[] | null {
  if (!Array.isArray(messages) || messages.length === 0) return null;
  const state: JsonObject[] = [];
  for (const message of messages) {
    // A sender name, refusal or tool call has no representation in this state.
    if (!isJsonObject(message) || !onlyKeys(message, ["role", "content"]) ||
      !isJsonString(message.role) || !ROLES.includes(message.role)) return null;
    const { role, content } = message;
    if (isJsonString(content)) {
      state.push({ role, content });
      continue;
    }
    if (!Array.isArray(content)) return null;
    const texts: string[] = [];
    for (const part of content) {
      if (!isJsonObject(part) || !onlyKeys(part, ["type", "text"]) ||
        part.type !== "text" || !isJsonString(part.text)) return null;
      texts.push(part.text);
    }
    state.push({ role, content: texts.join("\n") });
  }
  return state;
}

type DecisionQuestion =
  | { type: "noul"; instructions: string }
  | { type: "choice"; instructions: string; criteria: Record<string, string> }
  | { type: "score"; instructions: string; criteria: string[] };

function decisionQuestion(name: string, field: JsonValue): DecisionQuestion | null {
  if (!isJsonObject(field) || !validAnnotations(field)) return null;
  const instructions = (isJsonString(field.description) && field.description.trim()) || `Value of the field ${name}.`;
  if (field.type === "boolean" && onlyKeys(field, FIELD_KEYS)) return { type: "noul", instructions };
  if (field.type === "string" && onlyKeys(field, STRING_KEYS)) {
    const options = field.enum;
    if (!Array.isArray(options) || options.length < 2 || options.length > 32 ||
      !options.every(isJsonString) || options.some(option => option.length === 0) ||
      new Set(options).size !== options.length) return null;
    return { type: "choice", instructions, criteria: Object.fromEntries(options.map(option => [option, option])) };
  }
  if (field.type === "integer" && onlyKeys(field, INTEGER_KEYS)) {
    const { minimum, maximum } = field;
    if (!isJsonFiniteNumber(minimum) || !Number.isSafeInteger(minimum) ||
      !isJsonFiniteNumber(maximum) || !Number.isSafeInteger(maximum)) return null;
    const span = maximum - minimum + 1;
    if (span < 2 || span > 11) return null;
    return { type: "score", instructions, criteria: Array.from({ length: span }, (_, i) => String(minimum + i)) };
  }
  return null;
}

function scoreIndex(answer: JsonObject, span: number): number | null {
  const probabilities = answer.probabilities;
  if (!isJsonFiniteNumber(answer.score) || answer.score < 0 || answer.score > span - 1) return null;
  if (probabilities === undefined) return Math.round(answer.score);
  if (!isJsonObject(probabilities) || Object.keys(probabilities).length !== span) return null;
  let highest = 0;
  let winner = -1;
  for (let i = 0; i < span; i++) {
    const value = probabilities[String(i)];
    if (!isJsonFiniteNumber(value) || value < 0) return null;
    if (value > highest) {
      highest = value;
      winner = i;
    }
  }
  return winner < 0 ? null : winner;
}

function answerValue(question: DecisionQuestion, answer: JsonObject): string | boolean | number | null {
  if (question.type !== answer.type) return null;
  if (question.type === "noul") {
    const value = answer.noul;
    if (!isJsonFiniteNumber(value) || value < 0 || value > 1) return null;
    return value >= 0.5;
  }
  if (question.type === "choice") {
    return isJsonString(answer.choice) && Object.hasOwn(question.criteria, answer.choice) ? answer.choice : null;
  }
  const index = scoreIndex(answer, question.criteria.length);
  return index === null ? null : Number(question.criteria[index]);
}

/** `systemone`: OpenRouter's `/systemone`. `gemini`: Google's Decisions API. */
export type DecisionWire = "systemone" | "gemini";

/** SERVE-012 / BILL-001: Google's Decisions token counts. Google bills no output, so an absent
 * `total_output_tokens` is 0; a present but invalid one is null. Null when input is unusable. */
export function geminiDecisionTokens(usage: JsonValue | undefined): { promptTokens: number; completionTokens: number | null } | null {
  if (usage === undefined || !isJsonObject(usage)) return null;
  const count = (value: JsonValue | undefined): number | null =>
    isJsonFiniteNumber(value) && Number.isSafeInteger(value) && value >= 0 ? value : null;
  const promptTokens = count(usage.total_input_tokens);
  if (promptTokens === null) return null;
  return { promptTokens, completionTokens: usage.total_output_tokens === undefined ? 0 : count(usage.total_output_tokens) };
}

function renderChatResponse(response: JsonObject, model: string, questions: Record<string, DecisionQuestion>,
  wire: DecisionWire): JsonObject | null {
  const answers = response.answers;
  const usage = response.usage;
  // Google blocks an unsafe input as a whole: no question is answered, and `answers` may be absent.
  const feedback = response.prompt_feedback;
  let refused = wire === "gemini" && isJsonObject(feedback) && isJsonString(feedback.block_reason);
  if ((!refused && !isJsonObject(answers)) || !isJsonObject(usage)) return null;
  // BILL-001: SystemOne answers need an authoritative provider price before delivery. Google reports
  // tokens only; its target's frozen contract prices them at settlement.
  const google = wire === "gemini" ? geminiDecisionTokens(usage) : null;
  const prompt = google ? google.promptTokens : usage.input_tokens;
  const completion = google ? google.completionTokens : usage.output_tokens;
  const cost = wire === "gemini" ? null : usage.cost;
  if (wire === "systemone" && (!isJsonFiniteNumber(cost) || cost < 0)) return null;
  if (!isJsonFiniteNumber(prompt) || !Number.isSafeInteger(prompt) || prompt < 0 ||
    !isJsonFiniteNumber(completion) || !Number.isSafeInteger(completion) || completion < 0 ||
    !Number.isSafeInteger(prompt + completion)) return null;
  const values: [string, JsonValue][] = [];
  if (!refused && isJsonObject(answers)) for (const [key, question] of Object.entries(questions)) {
    const answer = answers[key];
    if (!Object.hasOwn(answers, key) || !isJsonObject(answer)) return null;
    if (answer.type === "refusal") {
      refused = true;
      continue;
    }
    const value = answerValue(question, answer);
    if (value === null) return null;
    values.push([key, value]);
  }
  const message: JsonObject = refused ? { role: "assistant", content: null, refusal: "The model declined to answer this request." }
    : { role: "assistant", content: JSON.stringify(Object.fromEntries(values)) };
  const counts: JsonObject = { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion };
  if (cost !== null && cost !== undefined) counts.cost = cost;
  const envelope: JsonObject = {
    id: isJsonString(response.id) ? response.id : "dec_0", object: "chat.completion", model,
    created: Math.floor(Date.now() / 1_000),
    choices: [{ index: 0, message, finish_reason: refused ? "content_filter" : "stop" }], usage: counts
  };
  // SERVE-008: settlement reads the reported endpoint; publicResponse strips it at delivery.
  if (isJsonString(response.provider)) envelope.provider = response.provider;
  return envelope;
}

export type LoweredDecisionSchema = {
  state: JsonObject[];
  /** Google's Decisions `input`: one user message as itself, a conversation as labelled turns. */
  input: string;
  questions: Record<string, DecisionQuestion>;
  render(response: JsonObject, canonicalModel: string, wire?: DecisionWire): JsonObject | null;
};

function textInput(state: JsonObject[]): string {
  const only = state.length === 1 ? state[0] : undefined;
  if (only?.role === "user" && isJsonString(only.content)) return only.content;
  return state.map(message => `${String(message.role)}: ${String(message.content)}`).join("\n\n");
}

export function lowerDecisionSchema(family: string, body: JsonObject): LoweredDecisionSchema | { reason: string } {
  if (family !== "openai_chat_completions") return { reason: "unsupported_family" };
  const format = body.response_format;
  if (!isJsonObject(format) || format.type !== "json_schema" || !isJsonObject(format.json_schema) ||
    format.json_schema.strict !== true) return { reason: "strict_schema_required" };
  // SERVE-008: top_logprobs is active only with logprobs: true on Chat, as at ingress.
  if (body.stream === true || (body.n !== undefined && body.n !== 1) ||
    body.logprobs === true || (body.stop !== undefined && body.stop !== null) ||
    (body.truncation !== undefined && body.truncation !== "disabled") ||
    DECISION_UNSUPPORTED_CONTROL_KEYS.some(key => Object.hasOwn(body, key)) ||
    containsCacheControl(body)) return { reason: "unsupported_request_control" };

  const schema = format.json_schema.schema;
  if (!isJsonObject(schema) || !onlyKeys(schema, ROOT_KEYS) || !validAnnotations(schema) || schema.type !== "object" ||
    schema.additionalProperties !== false || !isJsonObject(schema.properties)) return { reason: "unsupported_root_schema" };
  const fields = schema.properties;
  const properties = Object.entries(fields);
  if (properties.length < 1 || properties.length > 32 || properties.some(([key]) => key.length === 0) ||
    !Array.isArray(schema.required) || schema.required.length !== properties.length ||
    new Set(schema.required).size !== properties.length ||
    !schema.required.every(key => isJsonString(key) && Object.hasOwn(fields, key))) return { reason: "invalid_required_properties" };

  const entries: [string, DecisionQuestion][] = [];
  for (const [name, field] of properties) {
    const question = decisionQuestion(name, field);
    if (question === null) return { reason: "unsupported_property_schema" };
    entries.push([name, question]);
  }
  const state = decisionState(body.messages);
  if (state === null) return { reason: "text_messages_required" };
  const questions = Object.fromEntries(entries);
  if (new TextEncoder().encode(JSON.stringify({ state, questions })).length > DECISION_MAX_PAYLOAD_UTF8_BYTES) {
    return { reason: "decision_payload_too_large" };
  }
  return { state, input: textInput(state), questions,
    render: (response, canonicalModel, wire = "systemone") => renderChatResponse(response, canonicalModel, questions, wire) };
}
