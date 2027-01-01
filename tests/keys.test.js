import { test } from "node:test";
import assert from "node:assert/strict";
import { getGeminiKeys } from "../api/_lib.js";

test("getGeminiKeys returns empty when nothing is set", () => {
  assert.deepEqual(getGeminiKeys({}), []);
  assert.deepEqual(getGeminiKeys({ GEMINI_API_KEY: "  " }), []);
});

test("getGeminiKeys reads the single legacy key", () => {
  assert.deepEqual(getGeminiKeys({ GEMINI_API_KEY: "k1" }), ["k1"]);
});

test("getGeminiKeys parses comma and newline separated lists", () => {
  assert.deepEqual(
    getGeminiKeys({ GEMINI_API_KEYS: "k1, k2\nk3,,k4 \n" }),
    ["k1", "k2", "k3", "k4"],
  );
});

test("getGeminiKeys order: list, then single, then numbered", () => {
  assert.deepEqual(
    getGeminiKeys({
      GEMINI_API_KEYS: "a,b",
      GEMINI_API_KEY: "c",
      GEMINI_API_KEY_2: "d",
      GEMINI_API_KEY_3: "e",
      GEMINI_API_KEY_10: "f",
      GEMINI_API_KEY_11: "ignored",
    }),
    ["a", "b", "c", "d", "e", "f"],
  );
});

test("getGeminiKeys dedupes preserving first occurrence", () => {
  assert.deepEqual(
    getGeminiKeys({
      GEMINI_API_KEYS: "a,b,a",
      GEMINI_API_KEY: "b",
      GEMINI_API_KEY_2: " a ",
      GEMINI_API_KEY_3: "c",
    }),
    ["a", "b", "c"],
  );
});

import { getKeys, getGroqKeys, getAssemblyKeys } from "../api/_lib.js";

test("getKeys works for Groq prefix with numbered keys up to _5", () => {
  assert.deepEqual(
    getGroqKeys({
      GROQ_API_KEYS: "g1,g2",
      GROQ_API_KEY: "g3",
      GROQ_API_KEY_2: "g4",
      GROQ_API_KEY_5: "g5",
      GROQ_API_KEY_6: "ignored",
    }),
    ["g1", "g2", "g3", "g4", "g5"],
  );
  assert.deepEqual(getGroqKeys({}), []);
});

test("getKeys works for AssemblyAI prefix and dedupes", () => {
  assert.deepEqual(
    getAssemblyKeys({
      ASSEMBLYAI_API_KEY: "a1",
      ASSEMBLYAI_API_KEYS: "a1,a2",
      ASSEMBLYAI_API_KEY_3: "a3",
    }),
    ["a1", "a2", "a3"],
  );
});

test("getKeys generic prefix does not leak other providers", () => {
  assert.deepEqual(
    getKeys({ GEMINI_API_KEY: "x", GROQ_API_KEY: "y" }, "GROQ", 5),
    ["y"],
  );
});
