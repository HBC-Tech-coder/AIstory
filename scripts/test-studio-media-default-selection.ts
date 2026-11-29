import test from "node:test";
import assert from "node:assert/strict";

import {
  isUnderstandingOperation,
  parseUnderstandingDefaults,
  selectUnderstandingModel,
} from "../lib/studio-media/defaultSelection.ts";

type StudioMediaSelection = {
  readonly id: string;
  readonly label: string;
  readonly model: string;
  readonly operations: readonly string[];
  readonly verifiedOperations?: readonly string[];
};

type UnderstandingDefaults = Partial<
  Record<
    "understand-text" | "understand-image" | "understand-video" | "understand-audio",
    string
  >
>;

function selection(
  id: string,
  operations: string[],
  model = id,
): StudioMediaSelection {
  return { id, label: id, model, operations };
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const key of Object.keys(value as object)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

test("server default is selected even when it is not the first candidate", () => {
  const candidates = [
    selection("first", ["understand-text"]),
    selection("preferred", ["understand-text"]),
  ];
  const defaults: UnderstandingDefaults = { "understand-text": "preferred" };

  assert.equal(
    selectUnderstandingModel("understand-text", candidates, defaults)?.id,
    "preferred",
  );
});

test("verified model wins over an unverified configured default, manual test choice remains possible", () => {
  const candidates = [
    selection("pending", ["understand-text"]),
    {...selection("proved", ["understand-text"]), verifiedOperations:["understand-text"]},
  ];
  const defaults: UnderstandingDefaults = {"understand-text":"pending"};
  assert.equal(selectUnderstandingModel("understand-text", candidates, defaults)?.id, "proved");
  assert.equal(selectUnderstandingModel("understand-text", candidates, defaults,
    {"understand-text":"pending"})?.id, "pending");
  assert.equal(selectUnderstandingModel("understand-image", candidates, defaults), null);
});

test("a valid manual selection overrides a newly arrived default", () => {
  const candidates = [
    selection("manual", ["understand-text"]),
    selection("default", ["understand-text"]),
  ];

  assert.equal(
    selectUnderstandingModel(
      "understand-text",
      candidates,
      { "understand-text": "default" },
      { "understand-text": "manual" },
    )?.id,
    "manual",
  );
});

test("missing, invalid, and wrong-operation defaults fall back to the first matching candidate", () => {
  const candidates = [
    selection("first", ["understand-text"]),
    selection("preferred", ["understand-text"]),
  ];

  assert.equal(selectUnderstandingModel("understand-text", candidates, {})?.id, "first");
  assert.equal(
    selectUnderstandingModel("understand-text", candidates, undefined)?.id,
    "first",
  );
  assert.equal(
    selectUnderstandingModel("understand-text", candidates, {
      "understand-image": "preferred",
    })?.id,
    "first",
  );
  assert.equal(
    selectUnderstandingModel("understand-text", candidates, {
      "understand-text": "not-configured",
    })?.id,
    "first",
  );
});

test("an invalid or wrong-operation manual selection falls back to the configured default", () => {
  const candidates = [
    selection("first", ["understand-text"]),
    selection("default", ["understand-text"]),
    selection("image-only", ["understand-image"]),
  ];

  assert.equal(
    selectUnderstandingModel(
      "understand-text",
      candidates,
      { "understand-text": "default" },
      { "understand-text": "stale" },
    )?.id,
    "default",
  );
  assert.equal(
    selectUnderstandingModel(
      "understand-text",
      candidates,
      { "understand-text": "default" },
      { "understand-text": "image-only" },
    )?.id,
    "default",
  );
});

test("removing a selected candidate selects the next valid default", () => {
  const before = [
    selection("manual", ["understand-text"]),
    selection("default", ["understand-text"]),
    selection("later", ["understand-text"]),
  ];
  const after = before.slice(1);

  assert.equal(
    selectUnderstandingModel(
      "understand-text",
      before,
      { "understand-text": "default" },
      { "understand-text": "manual" },
    )?.id,
    "manual",
  );
  assert.equal(
    selectUnderstandingModel(
      "understand-text",
      after,
      { "understand-text": "default" },
      { "understand-text": "manual" },
    )?.id,
    "default",
  );
});

test("an empty candidate list selects null", () => {
  assert.equal(
    selectUnderstandingModel("understand-audio", [], {
      "understand-audio": "anything",
    }),
    null,
  );
});

test("a shared model ID serves several operations without leaking a manual image choice into text", () => {
  const candidates = [
    selection("text-only", ["understand-text"]),
    selection("shared", ["understand-text", "understand-image"]),
  ];
  const manual = { "understand-image": "shared" };
  const defaults: UnderstandingDefaults = { "understand-image": "shared" };

  assert.equal(
    selectUnderstandingModel("understand-text", candidates, defaults, manual)?.id,
    "text-only",
  );
  assert.equal(
    selectUnderstandingModel("understand-image", candidates, defaults, manual)?.id,
    "shared",
  );
});

test("generation operations are ignored by the parser and guard", () => {
  const parsed = parseUnderstandingDefaults({
    "generate-text": "generation-only",
    "understand-text": "understanding-text",
    "understand-image": "",
  });

  assert.deepEqual(parsed, { "understand-text": "understanding-text" });
  assert.deepEqual(parseUnderstandingDefaults({ "generate-image": "generation-only" }), {});
  assert.equal(isUnderstandingOperation("generate-text"), false);
  assert.equal(isUnderstandingOperation("understand-text"), true);

  const candidates = [
    selection("first", ["understand-text"]),
    selection("generation-only", ["understand-text"]),
  ];
  assert.equal(
    selectUnderstandingModel("understand-text", candidates, {
      "generate-text": "generation-only",
    } as unknown as UnderstandingDefaults)?.id,
    "first",
  );
});

test("malformed values and inherited prototype properties are ignored", () => {
  assert.deepEqual(parseUnderstandingDefaults(null), {});
  assert.deepEqual(parseUnderstandingDefaults([]), {});
  assert.deepEqual(parseUnderstandingDefaults("defaults"), {});
  assert.deepEqual(
    parseUnderstandingDefaults({ "understand-text": 42, "understand-image": "   " }),
    {},
  );

  const inherited = Object.create({
    "understand-text": "from-prototype",
  }) as Record<string, unknown>;
  assert.deepEqual(parseUnderstandingDefaults(inherited), {});

  const candidates = [
    selection("first", ["understand-text"]),
    selection("default", ["understand-text"]),
  ];
  const inheritedManual = Object.create({
    "understand-text": "first",
  }) as Partial<Record<"understand-text", string>>;

  assert.equal(
    selectUnderstandingModel(
      "understand-text",
      candidates,
      { "understand-text": "default" },
      inheritedManual,
    )?.id,
    "default",
  );
});

test("selection and parsing never mutate their inputs", () => {
  const candidates = deepFreeze([
    selection("first", ["understand-text", "understand-image"]),
    selection("default", ["understand-text"]),
  ]);
  const defaults = deepFreeze<UnderstandingDefaults>({
    "understand-text": "default",
    "understand-image": "first",
  });
  const manual = deepFreeze({ "understand-image": "first" });
  const snapshot = JSON.stringify({ candidates, defaults, manual });

  assert.equal(
    selectUnderstandingModel("understand-text", candidates, defaults, manual)?.id,
    "default",
  );
  assert.equal(
    selectUnderstandingModel("understand-image", candidates, defaults, manual)?.id,
    "first",
  );
  assert.deepEqual(parseUnderstandingDefaults(defaults), defaults);
  assert.equal(JSON.stringify({ candidates, defaults, manual }), snapshot);
  assert.equal(Object.isFrozen(candidates), true);
  assert.equal(Object.isFrozen(defaults), true);
  assert.equal(Object.isFrozen(manual), true);
});
