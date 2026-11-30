import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { classify } from "./mock-ai.mjs";

const html = await readFile(new URL("./index.html", import.meta.url));

export const ALLOWED_TOPICS = new Set(["delivery", "pricing", "other"]);
export const AI_TIMEOUT_MS = 300;

const MAX_BODY_BYTES = 1024 * 1024;
const MANUAL_REVIEW = Object.freeze({
  status: "manual_review",
  topic: null,
  draft: null,
});

function json(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseTriageInput(rawBody) {
  let parsed;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return null;
  }

  if (!isPlainObject(parsed) || typeof parsed.text !== "string") {
    return null;
  }

  const text = parsed.text.trim();
  return text.length > 0 ? text : null;
}

export function validateModelOutput(rawOutput) {
  if (typeof rawOutput !== "string") {
    return null;
  }

  let parsed;
  try {
    parsed = JSON.parse(rawOutput);
  } catch {
    return null;
  }

  if (!isPlainObject(parsed)) {
    return null;
  }

  const { topic, draft } = parsed;
  if (typeof topic !== "string" || !ALLOWED_TOPICS.has(topic)) {
    return null;
  }

  if (typeof draft !== "string" || draft.trim().length === 0) {
    return null;
  }

  return {
    status: "ready",
    topic,
    draft: draft.trim(),
  };
}

async function classifyWithTimeout(text, { classifier = classify, timeoutMs = AI_TIMEOUT_MS } = {}) {
  const controller = new AbortController();
  let timerId;

  const modelPromise = Promise.resolve().then(() =>
    classifier(text, { signal: controller.signal }),
  );
  // Prevent unhandled rejection if timeout settles first and the classifier rejects later.
  modelPromise.catch(() => {});

  const timeoutPromise = new Promise((_, reject) => {
    timerId = setTimeout(() => {
      controller.abort();
      reject(new Error("AI request timed out"));
    }, timeoutMs);
  });

  try {
    return await Promise.race([modelPromise, timeoutPromise]);
  } finally {
    clearTimeout(timerId);
  }
}

export async function triageText(text, options) {
  try {
    const rawOutput = await classifyWithTimeout(text, options);
    const validated = validateModelOutput(rawOutput);
    return validated ?? { ...MANUAL_REVIEW };
  } catch {
    return { ...MANUAL_REVIEW };
  }
}

async function readBody(request, maxBytes = MAX_BODY_BYTES) {
  const chunks = [];
  let totalBytes = 0;

  for await (const chunk of request) {
    totalBytes += chunk.length;
    if (totalBytes > maxBytes) {
      throw new RangeError("Request body too large");
    }
    chunks.push(chunk);
  }

  return Buffer.concat(chunks).toString("utf8");
}

export function createAppServer({ classifier = classify, timeoutMs = AI_TIMEOUT_MS } = {}) {
  return createServer(async (request, response) => {
    const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;

    if (request.method === "GET" && pathname === "/") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(html);
      return;
    }

    if (request.method !== "POST" || pathname !== "/api/triage") {
      return json(response, 404, { status: "not_found" });
    }

    try {
      const rawBody = await readBody(request);
      const text = parseTriageInput(rawBody);
      if (text === null) {
        return json(response, 400, { status: "invalid_input" });
      }

      const result = await triageText(text, { classifier, timeoutMs });
      return json(response, 200, result);
    } catch (error) {
      if (error instanceof RangeError) {
        return json(response, 413, { status: "payload_too_large" });
      }
      return json(response, 500, { status: "server_error" });
    }
  });
}

const isMainModule =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMainModule) {
  const port = Number(process.env.PORT || 3000);
  const server = createAppServer();
  server.listen(port, "127.0.0.1", () => {
    console.log(`Server listening on http://127.0.0.1:${port}`);
  });
}
