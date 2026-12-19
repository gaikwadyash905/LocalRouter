import assert from "node:assert/strict";
import test from "node:test";
import { deterministicRedact } from "../dist/redactor.js";
import { assertLocalEndpoint } from "../dist/providers/openai-compat.js";
import { selectBestModel } from "../dist/router.js";
import { DEFAULT_PRIVATE_PATTERNS, isPathInside } from "../dist/policy.js";

test("deterministicRedact scrubs emails, API keys, PAN, Aadhaar, and phones", () => {
  const input =
    "Contact alice@example.com or +91-9876543210. Key: sk-1234567890abcdefghijklmnop. PAN: ABCDE1234F. Aadhaar: 1234 5678 9012.";
  const res = deterministicRedact(input);
  assert.ok(!res.cleanedText.includes("alice@example.com"));
  assert.ok(!res.cleanedText.includes("sk-1234567890abcdefghijklmnop"));
  assert.ok(!res.cleanedText.includes("ABCDE1234F"));
  assert.ok(!res.cleanedText.includes("1234 5678 9012"));
  assert.equal(res.counts.EMAIL, 1);
  assert.equal(res.counts.API_KEY, 1);
  assert.equal(res.counts.PAN_ID, 1);
  assert.equal(res.counts.AADHAAR, 1);
});

test("assertLocalEndpoint allows localhost/LAN and rejects public internet hosts", () => {
  assert.doesNotThrow(() => assertLocalEndpoint("http://127.0.0.1:1234/v1"));
  assert.doesNotThrow(() => assertLocalEndpoint("http://localhost:11434"));
  assert.doesNotThrow(() => assertLocalEndpoint("http://192.168.1.50:8080/v1"));
  assert.throws(() => assertLocalEndpoint("https://api.openai.com/v1"), /Refusing non-local endpoint/);
});

test("selectBestModel picks fast model for classify and ignores embedding models", () => {
  const models = [
    {
      id: "nomic-embed-text:latest",
      name: "nomic-embed-text:latest",
      provider: "ollama",
      sizeBytes: 3e8,
      parameterSize: "0.3B",
      contextWindow: 8192,
      speedTier: "fast",
      strengths: ["fast", "classify"],
      available: true,
    },
    {
      id: "qwen2.5:3b",
      name: "qwen2.5:3b",
      provider: "ollama",
      sizeBytes: 2e9,
      parameterSize: "3B",
      contextWindow: 32768,
      speedTier: "fast",
      strengths: ["fast", "classify", "extract"],
      available: true,
    },
    {
      id: "qwen2.5:14b",
      name: "qwen2.5:14b",
      provider: "ollama",
      sizeBytes: 9e9,
      parameterSize: "14B",
      contextWindow: 32768,
      speedTier: "slow",
      strengths: ["classify", "extract", "summarize", "redact", "reasoning"],
      available: true,
    },
  ];

  const forClassify = selectBestModel(models, "classify", 500, "private");
  assert.equal(forClassify.id, "qwen2.5:3b");

  const forSummarize = selectBestModel(models, "summarize", 2000, "private");
  assert.equal(forSummarize.id, "qwen2.5:14b");
});

test("policy helpers detect built-in secrets and nested paths", () => {
  assert.ok(DEFAULT_PRIVATE_PATTERNS.some((r) => r.test("/home/user/project/.env.local")));
  assert.ok(DEFAULT_PRIVATE_PATTERNS.some((r) => r.test("/home/user/.ssh/id_rsa")));
  assert.equal(isPathInside("/a/b/c.txt", "/a/b"), true);
  assert.equal(isPathInside("/a/b2/c.txt", "/a/b"), false);
});
