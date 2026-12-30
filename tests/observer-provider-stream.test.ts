import { afterEach, expect, it, vi } from "vitest";
import { runObserver } from "../src/om/agents/observer/agent.js";
import { providerStreamKey } from "../src/om/provider-stream.js";
import { reflectionTestModel } from "./fixtures/reflection-model.js";
import { createScriptedStream } from "./fixtures/scripted-stream.js";

const compat = vi.hoisted(() => vi.fn());
vi.mock("@earendil-works/pi-ai/compat", async (original) => ({
  ...(await original<typeof import("@earendil-works/pi-ai/compat")>()),
  streamSimple: compat,
}));

afterEach(() => {
  compat.mockReset();
  vi.unstubAllGlobals();
});

it.each([
  { provider: "alpha", expected: "alpha" },
  { provider: "beta", expected: "beta" },
  { provider: "captured", expected: "captured" },
  { provider: "unknown", expected: "compat" },
])(
  "routes the observer to $expected for $provider on a shared API",
  async ({ provider, expected }) => {
    const model = { ...reflectionTestModel, provider, id: "shared-model" };
    const scripted = createScriptedStream("record_observations");

    /** 为每条路径生成带来源标记的离线响应，便于识别实际处理请求的流。 */
    function handler(source: string) {
      const turn = scripted.toolCallTurn({
        observations: [{ content: source, relevance: "high", sourceEntryIds: ["entry-a"] }],
        complete: true,
      });
      return scripted.stream([{ ...turn, provider, model: model.id }]);
    }

    const alpha = handler("alpha");
    const beta = handler("beta");
    const captured = handler("captured");
    const fallback = handler("compat");
    compat.mockImplementation(fallback.streamFn);
    const configs = new Map([
      ["alpha", { api: model.api, streamSimple: alpha.streamFn }],
      ["beta", { api: model.api, streamSimple: beta.streamFn }],
    ]);
    vi.stubGlobal(
      Symbol.for("pi-blackhole:provider-streams"),
      new Map([[providerStreamKey("captured", model.api), captured.streamFn]]),
    );

    const result = await runObserver({
      model,
      modelRegistry: {
        getRegisteredProviderIds: () => [...configs.keys()],
        getRegisteredProviderConfig: (id: string) => configs.get(id),
      },
      apiKey: "test",
      priorReflections: [],
      priorObservations: [],
      chunk: "[Source entry id: entry-a]\nUser asked for a memory update.",
      allowedSourceEntryIds: ["entry-a"],
      sourceEntryTimestamps: { "entry-a": "2026-05-02 10:30" },
    });

    expect(result.observations?.map((item) => item.content)).toEqual([expected]);
    expect(alpha.calls() + beta.calls() + captured.calls() + fallback.calls()).toBe(1);
  },
);
