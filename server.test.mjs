import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createAppServer } from "./server.mjs";

async function startTestServer(options) {
  const server = createAppServer(options);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

async function postTriage(baseUrl, body, { raw = false } = {}) {
  const response = await fetch(`${baseUrl}/api/triage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: raw ? body : JSON.stringify(body),
  });
  return {
    status: response.status,
    body: await response.json(),
  };
}

describe("POST /api/triage", () => {
  let app;

  before(async () => {
    app = await startTestServer();
  });

  after(async () => {
    await app.close();
  });

  describe("input validation", () => {
    const invalidPayloads = [
      ["empty string", { text: "" }],
      ["whitespace-only string", { text: "   \n\t  " }],
      ["missing text field", {}],
      ["numeric text", { text: 123 }],
      ["null text", { text: null }],
      ["boolean text", { text: true }],
      ["array text", { text: ["доставка"] }],
      ["object text", { text: { value: "доставка" } }],
      ["JSON null root", null],
      ["JSON string root", "просто строка"],
      ["JSON array root", ["доставка"]],
    ];

    for (const [label, payload] of invalidPayloads) {
      it(`returns 400 invalid_input for ${label}`, async () => {
        const res = await postTriage(app.baseUrl, payload);
        assert.equal(res.status, 400);
        assert.deepEqual(res.body, { status: "invalid_input" });
      });
    }

    it("returns 400 invalid_input for malformed JSON", async () => {
      const res = await postTriage(app.baseUrl, '{"text": "broken', { raw: true });
      assert.equal(res.status, 400);
      assert.deepEqual(res.body, { status: "invalid_input" });
    });

    it("returns 400 invalid_input for empty request body", async () => {
      const res = await postTriage(app.baseUrl, "", { raw: true });
      assert.equal(res.status, 400);
      assert.deepEqual(res.body, { status: "invalid_input" });
    });
  });

  describe("valid AI responses", () => {
    const validCases = [
      ["delivery", "Подскажите, когда приедет доставка заказа?"],
      ["pricing", "Подскажите стоимость годовой подписки?"],
      ["other", "Здравствуйте, нужен контакт бухгалтерии."],
    ];

    for (const [expectedTopic, text] of validCases) {
      it(`returns 200 ready with topic "${expectedTopic}"`, async () => {
        const res = await postTriage(app.baseUrl, { text });
        assert.equal(res.status, 200);
        assert.equal(res.body.status, "ready");
        assert.equal(res.body.topic, expectedTopic);
        assert.equal(typeof res.body.draft, "string");
        assert.ok(res.body.draft.trim().length > 0);
        assert.deepEqual(Object.keys(res.body).sort(), ["draft", "status", "topic"]);
      });
    }
  });

  describe("AI failure fallback (manual_review)", () => {
    it("falls back to manual_review within 300ms budget on [timeout]", async () => {
      const startedAt = performance.now();
      const res = await postTriage(app.baseUrl, { text: "Где мой заказ? [timeout]" });
      const elapsedMs = performance.now() - startedAt;

      assert.equal(res.status, 200);
      assert.deepEqual(res.body, {
        status: "manual_review",
        topic: null,
        draft: null,
      });
      assert.ok(elapsedMs >= 250, `Expected timeout around 300ms, got ${Math.round(elapsedMs)}ms`);
      assert.ok(elapsedMs < 800, `Expected abort before 1200ms mock delay, got ${Math.round(elapsedMs)}ms`);
    });

    for (const marker of ["[error]", "[bad-json]", "[bad-topic]", "[empty-draft]"]) {
      it(`falls back to manual_review on ${marker}`, async () => {
        const res = await postTriage(app.baseUrl, { text: `Заявка клиента ${marker}` });
        assert.equal(res.status, 200);
        assert.deepEqual(res.body, {
          status: "manual_review",
          topic: null,
          draft: null,
        });
      });
    }
  });

  describe("routing and HTML page", () => {
    it("serves the web page on GET /", async () => {
      const response = await fetch(`${app.baseUrl}/`);
      const body = await response.text();
      assert.equal(response.status, 200);
      assert.match(response.headers.get("content-type") ?? "", /text\/html/);
      assert.match(body, /Входящие заявки/);
    });

    it("returns 404 not_found for unknown endpoints", async () => {
      const response = await fetch(`${app.baseUrl}/api/triage`, { method: "GET" });
      assert.equal(response.status, 404);
      assert.deepEqual(await response.json(), { status: "not_found" });
    });
  });
});

describe("defensive model contract guards", () => {
  it("strips unexpected fields returned by a model", async () => {
    const app = await startTestServer({
      classifier: async () =>
        JSON.stringify({
          status: "injected",
          topic: "delivery",
          draft: "  Проверим статус доставки.  ",
          extraField: "should_not_leak",
        }),
    });

    try {
      const res = await postTriage(app.baseUrl, { text: "Где посылка?" });
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, {
        status: "ready",
        topic: "delivery",
        draft: "Проверим статус доставки.",
      });
    } finally {
      await app.close();
    }
  });

  it("enforces timeout even if a classifier ignores AbortSignal", async () => {
    const app = await startTestServer({
      timeoutMs: 80,
      classifier: () => new Promise(() => {}),
    });

    try {
      const startedAt = performance.now();
      const res = await postTriage(app.baseUrl, { text: "Зависшая модель" });
      const elapsedMs = performance.now() - startedAt;

      assert.equal(res.status, 200);
      assert.deepEqual(res.body, {
        status: "manual_review",
        topic: null,
        draft: null,
      });
      assert.ok(elapsedMs < 400, `Expected fast fallback, got ${Math.round(elapsedMs)}ms`);
    } finally {
      await app.close();
    }
  });
});
