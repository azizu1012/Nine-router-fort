/**
 * Graceful degradation for orchestrator sub-agent calls.
 *
 * A sub-agent cannot do anything useful with a raw upstream error: it has no way
 * to pick another provider or retry, and a hard error frame aborts the parent's
 * whole run. Detecting one and answering with a 200 that carries a
 * machine-readable reason lets the parent decide to degrade, retry or continue.
 *
 * Lives in open-sse/ rather than the app layer because chatCore.js is the caller
 * and the engine must not import from @/.
 */

import { FORMATS } from "../translator/formats.js";

const FALLBACK_ID = "subagent_error_fallback";

// Claude Code 2.1.330 emits exactly three system-prompt identities:
// "You are Claude Code..." (CLI), the same prefix for the Agent SDK, and
// "You are a Claude agent, built on Anthropic's Claude Agent SDK." for
// non-interactive/subagent runs. The last one does not contain "You are Claude Code".
const CLAUDE_SYSTEM_MARKERS = ["You are Claude Code", "You are a Claude agent"];

/**
 * Heuristic: a long tool-heavy agent session whose assistant turns carry
 * thinking blocks is an orchestrator sub-agent, not a human chat.
 * The explicit system-prompt marker is the strong signal; the shape heuristic
 * is the fallback for clients that do not set one.
 *
 * Claude Code / Cowork sessions look exactly like that (tool-heavy, many
 * thinking turns), yet they are first-class API clients with a strict Message
 * parser: a synthetic 200 is an "empty or malformed response" that aborts the
 * turn instead of degrading it. The shape heuristic must therefore stay off for
 * them; the explicit marker still applies.
 *
 * @param {object} body
 * @param {string|null} [clientTool] - detectClientTool() result
 */
export function isSubAgentRequest(body, clientTool = null) {
  if (!body) return false;

  if (Array.isArray(body.system)) {
    if (body.system.map((b) => b?.text || "").join("\n").includes("You are an expert software engineer")) {
      return true;
    }
  }
  const systemPrompt = body.system || "";
  if (typeof systemPrompt === "string" && systemPrompt.includes("You are an expert software engineer")) {
    return true;
  }

  // Claude Code identifies itself here even when the UA is not recognised (the
  // Desktop/Cowork third-party entrypoint). Check every identity it emits: the
  // Agent SDK/subagent prompt does not contain the "You are Claude Code" prefix.
  // Its Messages API parser is strict: a synthetic 200 is worse than the
  // upstream error.
  const systemText = Array.isArray(body.system)
    ? body.system.map((b) => b?.text || "").join("\n")
    : (typeof body.system === "string" ? body.system : "");
  if (clientTool === "claude" || CLAUDE_SYSTEM_MARKERS.some((marker) => systemText.includes(marker))) {
    return false;
  }

  if (Array.isArray(body.messages) && body.messages.length > 5) {
    const toolCount = Array.isArray(body.tools) ? body.tools.length : 0;
    const thinkingTurnCount = body.messages.filter((m) =>
      m.role === "assistant" && m.content?.some?.((c) => c?.type === "thinking")
    ).length;
    if (toolCount > 0 && thinkingTurnCount > 3) return true;
  }

  return false;
}

// Ordered: first match wins, so put the specific patterns before the generic ones.
const SUB_AGENT_REASONS = [
  [/(401|unauthorized|invalid_grant|invalid_client)/i, "auth_expired"],
  [/(429|rate.?limit|too many requests|quota)/i, "rate_limited"],
  [/insufficient_quota|quota_exceeded|billing|payment/i, "quota_exceeded"],
  [/no available|all accounts|unavailable|exhausted/i, "pool_exhausted"],
];

function classifySubAgentError(errorMsg) {
  for (const [pattern, reason] of SUB_AGENT_REASONS) {
    if (pattern.test(errorMsg)) return reason;
  }
  return "pool_exhausted";
}

function buildPayload(body, error) {
  const errorMsg = String(error?.message || error || "");
  return {
    _subagent_error: true,
    reason: classifySubAgentError(errorMsg),
    message: errorMsg.slice(0, 500),
    suggestion: "The upstream provider errored. This sub-agent turn degraded gracefully instead of aborting the run.",
  };
}

function sse(events) {
  return events
    .map(({ event, data }) => `${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`)
    .join("");
}

function claudeMessage(body, text) {
  return {
    id: `msg_${FALLBACK_ID}`,
    type: "message",
    role: "assistant",
    model: body?.model || "unknown",
    content: [{ type: "text", text }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 0, output_tokens: 0 },
  };
}

function claudeStream(body, text) {
  return sse([
    {
      event: "message_start",
      data: {
        type: "message_start",
        message: { ...claudeMessage(body, ""), content: [], stop_reason: null, usage: { input_tokens: 0, output_tokens: 0 } },
      },
    },
    { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
    { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } },
    { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
    { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 0 } } },
    { event: "message_stop", data: { type: "message_stop" } },
  ]);
}

function openAIChatCompletions(body, text) {
  return {
    id: `chatcmpl_${FALLBACK_ID}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: body?.model || "unknown",
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  };
}

function openAIChatStream(body, text) {
  const base = { id: `chatcmpl_${FALLBACK_ID}`, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: body?.model || "unknown" };
  return sse([
    { data: { ...base, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] } },
    { data: { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] } },
  ]) + "data: [DONE]\n\n";
}

function responsesObject(body, text) {
  return {
    id: `resp_${FALLBACK_ID}`,
    object: "response",
    status: "completed",
    created: Math.floor(Date.now() / 1000),
    model: body?.model || "unknown",
    output: [{
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text }],
    }],
    usage: { input_tokens: 0, output_tokens: 0 },
  };
}

function responsesStream(body, text) {
  const response = responsesObject(body, text);
  return sse([
    { event: "response.created", data: { type: "response.created", response: { ...response, status: "in_progress", output: [] } } },
    {
      event: "response.output_item.added",
      data: { type: "response.output_item.added", output_index: 0, item: { id: `msg_${FALLBACK_ID}`, type: "message", role: "assistant", content: [] } },
    },
    { event: "response.output_text.delta", data: { type: "response.output_text.delta", item_id: `msg_${FALLBACK_ID}`, output_index: 0, content_index: 0, delta: text } },
    { event: "response.output_text.done", data: { type: "response.output_text.done", item_id: `msg_${FALLBACK_ID}`, output_index: 0, content_index: 0, text } },
    { event: "response.completed", data: { type: "response.completed", response } },
  ]);
}

/**
 * Build a 200 Response in the client's own wire format whose single content
 * block is a JSON document describing the failure.
 *
 * @param {object} body - original client request body
 * @param {Error|string} error
 * @param {string} sourceFormat - detected client format
 * @param {boolean} [stream] - effective response mode (chatCore's `stream`)
 * @returns {Response}
 */
export function handleSubAgentError(body, error, sourceFormat, stream = body?.stream !== false) {
  const payload = buildPayload(body, error);
  const text = JSON.stringify(payload);
  const wantsStream = stream;
  const isResponses = sourceFormat === FORMATS.OPENAI_RESPONSES || sourceFormat === FORMATS.OPENAI_RESPONSE;
  // Internal marker: a combo must try its remaining members before accepting a
  // degraded turn. Without it the synthetic 200 looks like a real success and
  // masks a healthy fallback model.
  const headers = {
    "Content-Type": wantsStream ? "text/event-stream" : "application/json",
    "x-9r-subagent-fallback": "1",
  };

  if (isResponses) {
    return new Response(
      wantsStream ? responsesStream(body, text) : JSON.stringify(responsesObject(body, text)),
      { status: 200, headers }
    );
  }

  if (sourceFormat === FORMATS.CLAUDE) {
    return new Response(
      wantsStream ? claudeStream(body, text) : JSON.stringify(claudeMessage(body, text)),
      { status: 200, headers }
    );
  }

  return new Response(
    wantsStream ? openAIChatStream(body, text) : JSON.stringify(openAIChatCompletions(body, text)),
    { status: 200, headers }
  );
}
