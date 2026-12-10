// Regression: a long, tool-heavy Claude Code/Cowork request (many messages,
// tools, >3 thinking turns) used to match the sub-agent shape heuristic on a
// provider 503. chatCore then answered with a synthetic 200 that Claude's
// Messages parser rejects: a data-only SSE with 0 `event:` lines (the streaming
// attempt) and an OpenAI Responses object instead of a Message (the
// non-streaming retry). The combo also treated that 200 as success and never
// tried the healthy member.
import { describe, expect, it } from "vitest";
import { isSubAgentRequest, handleSubAgentError } from "../../open-sse/utils/subAgentFallback.js";
import { handleComboChat } from "../../open-sse/services/combo.js";

const log = { info() {}, warn() {}, error() {}, debug() {}, line() {}, errorLine() {} };

const claudeBody = {
  model: "claude-Deepsuck",
  stream: true,
  system: [{ type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude." }],
  tools: [{ name: "Bash", input_schema: { type: "object" } }],
  messages: [
    { role: "user", content: "go" },
    ...Array.from({ length: 5 }, (_, i) => ([
      { role: "assistant", content: [{ type: "thinking", thinking: `t${i}` }, { type: "text", text: `s${i}` }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: `t${i}`, content: "ok" }] },
    ])).flat(),
  ],
};

const err = new Error('[503]: {"error":{"message":"Upstream service is unavailable"}}');

describe("sub-agent fallback", () => {
  it("does not treat a Claude Code session as a sub-agent", () => {
    expect(isSubAgentRequest(claudeBody, "claude")).toBe(false);
    expect(isSubAgentRequest({ ...claudeBody, system: claudeBody.system[0].text }, null)).toBe(false);
  });

  it("does not treat the Claude Agent SDK subagent prompt as an orchestrator", () => {
    // Claude Code 2.1.330 uses this identity for non-interactive/subagent
    // runs. It lacks the "You are Claude Code" prefix, so a UA that is not
    // detected as claude (Desktop/Cowork) used to fall through to the shape
    // heuristic and receive a synthetic 200 its parser rejects.
    const sdkBody = {
      ...claudeBody,
      system: [{ type: "text", text: "You are a Claude agent, built on Anthropic's Claude Agent SDK." }],
    };
    expect(isSubAgentRequest(sdkBody, null)).toBe(false);
    expect(isSubAgentRequest(sdkBody, "claude")).toBe(false);
  });

  it("still detects a non-Claude long tool-heavy session by shape", () => {
    expect(isSubAgentRequest({ ...claudeBody, system: "You are a helpful orchestrator." }, null)).toBe(true);
  });

  it("still detects the explicit orchestrator marker", () => {
    expect(isSubAgentRequest({ ...claudeBody, system: "You are an expert software engineer" }, "claude")).toBe(true);
  });

  it("answers Claude with a wire-correct Message and SSE (event: lines)", async () => {
    const json = handleSubAgentError({ ...claudeBody, stream: false }, err, "claude", false);
    const message = await json.json();
    expect(message.type).toBe("message");
    expect(message.content[0].type).toBe("text");

    const stream = handleSubAgentError(claudeBody, err, "claude", true);
    expect(stream.headers.get("content-type")).toBe("text/event-stream");
    expect(stream.headers.get("x-9r-subagent-fallback")).toBe("1");
    const text = await stream.text();
    const events = [...text.matchAll(/^event: (\S+)/gm)].map((m) => m[1]);
    expect(events).toEqual([
      "message_start", "content_block_start", "content_block_delta",
      "content_block_stop", "message_delta", "message_stop",
    ]);
  });

  it("tries the next combo member before accepting the degraded 200", async () => {
    const calls = [];
    const result = await handleComboChat({
      body: { ...claudeBody, stream: false },
      models: ["s/failing", "s/healthy"],
      handleSingleModel: async (_body, model) => {
        calls.push(model);
        if (model === "s/failing") return handleSubAgentError({ ...claudeBody, stream: false }, err, "claude", false);
        return new Response(JSON.stringify({ type: "message", content: [{ type: "text", text: "ok" }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
      log,
      comboName: "subagent-fallback-test",
      comboStrategy: "fallback",
      autoSwitch: false,
    });
    expect(calls).toEqual(["s/failing", "s/healthy"]);
    expect((await result.json()).content[0].text).toBe("ok");
  });
});
