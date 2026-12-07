// Run: node --test silo-fetch.test.ts   (Node 22.18+/24 strips the types)
import assert from "node:assert/strict";
import { test } from "node:test";
import { problemMessage, problemPatch, problemTag, siloFetch } from "./silo-fetch.ts";

const base = "https://silo.milopolis.org";
const json = (status: number, body: unknown, type = "application/json") =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": type } });

const fake = (routes: Record<string, () => Response>) => {
  const calls: string[] = [];
  const fetcher = (async (input: RequestInfo | URL) => {
    const path = new URL(String(input)).pathname;
    calls.push(path);
    const route = routes[path];
    if (!route) throw new Error(`unexpected ${path}`);
    return route();
  }) as typeof fetch;
  return { fetcher, calls };
};

const disabledProblem = {
  type: "https://siloserver.org/docs/api/v2/problems/policy_editor_disabled",
  title: "Forbidden",
  status: 403,
  detail: "The policy editor is disabled.",
  instance: "urn:silo:request:1",
};

test("problem+json errors become {_tag, message} with status, type, detail, field errors and request", async () => {
  const { fetcher } = fake({
    "/api/v2/things": () => json(422, {
      ...disabledProblem, status: 422, type: "https://siloserver.org/docs/api/v2/problems/validation_failed",
      detail: "The request did not pass validation; see errors.",
      errors: [{ location: "body.name", code: "required", detail: "name is required" }],
    }, "application/problem+json; charset=utf-8"),
  });
  const response = await siloFetch(fetcher)(`${base}/api/v2/things`);
  assert.equal(response.status, 422);
  const body = await response.json();
  // Exactly the patched Problem schema's fields, so it decodes and stays far under the 64 KiB limit.
  assert.deepEqual(Object.keys(body).sort(), [...problemPatch.value.required].sort());
  assert.equal(body._tag, problemPatch.value.properties._tag.const);
  assert.equal(body._tag, problemTag);
  assert.equal(
    body.message,
    "Silo 422 https://siloserver.org/docs/api/v2/problems/validation_failed | The request did not pass validation; see errors. | errors: body.name required: name is required | request urn:silo:request:1",
  );
});

test("a long detail never pushes status and type out of the first 1024 characters", () => {
  const message = problemMessage(503, { type: "https://siloserver.org/docs/api/v2/problems/unavailable", detail: "x".repeat(5000) });
  assert.ok(message.slice(0, 1024).startsWith("Silo 503 https://siloserver.org/docs/api/v2/problems/unavailable | x"));
  assert.equal(message.length, 2000);
  assert.ok(problemMessage(400, { type: "" }).startsWith("Silo 400 about:blank"));
});

test("success and non-problem errors pass through untouched", async () => {
  const ok = json(200, { a: 1 });
  const plain = new Response("nope", { status: 500, headers: { "content-type": "text/plain" } });
  const broken = new Response("{not json", { status: 400, headers: { "content-type": "application/problem+json" } });
  const { fetcher } = fake({ "/a": () => ok, "/b": () => plain, "/c": () => broken });
  const wrapped = siloFetch(fetcher);
  assert.equal(await wrapped(`${base}/a`), ok);
  assert.equal(await wrapped(`${base}/b`), plain);
  assert.equal(await (await wrapped(`${base}/c`)).text(), "{not json");
});

test("oversized, stalled or broken problem bodies keep status and headers but drop the body", async () => {
  const stream = (parts: Uint8Array[], end: "close" | "stall" | "error") =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const part of parts) controller.enqueue(part);
        if (end === "close") controller.close();
        if (end === "error") controller.error(new Error("reset"));
      },
    });
  const problemHeaders = { "content-type": "application/problem+json", "retry-after": "5", "content-encoding": "gzip" };
  const cases = [
    stream([new Uint8Array(40000), new Uint8Array(40000)], "close"), // chunked, no content-length, over 64 KiB
    stream([new Uint8Array(1)], "stall"),
    stream([new Uint8Array(1)], "error"),
  ];
  for (const body of cases) {
    const { fetcher } = fake({ "/x": () => new Response(body, { status: 503, headers: problemHeaders }) });
    const started = Date.now();
    const response = await siloFetch(fetcher)(`${base}/x`);
    assert.ok(Date.now() - started < 2500);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("retry-after"), "5");
    assert.equal(response.headers.get("content-encoding"), null);
    assert.equal(await response.text(), "");
  }
});

test("admin policy calls fail fast when editor_available is false", async () => {
  const { fetcher, calls } = fake({
    "/api/v2/policy/capability": () => json(200, { enabled: true, editor_available: false }),
  });
  const response = await siloFetch(fetcher)(`${base}/api/v2/admin/policy/documents`, {
    method: "POST",
    headers: { authorization: "Bearer handle" },
  });
  assert.deepEqual(calls, ["/api/v2/policy/capability"]);
  assert.equal(response.status, 403);
  const body = await response.json();
  assert.equal(body._tag, problemTag);
  assert.match(body.message, /^Silo 403 https:\/\/siloserver\.org\/docs\/api\/v2\/problems\/policy_editor_disabled \| /);
  assert.match(body.message, /enabled: true, state: undefined/);
  assert.match(body.message, /policy\.editor_enabled/);
});

test("an abort during the capability check rejects instead of failing open", async () => {
  const controller = new AbortController();
  const { fetcher, calls } = fake({
    "/api/v2/policy/capability": () => { controller.abort(new Error("aborted")); throw new DOMException("aborted", "AbortError"); },
    "/api/v2/admin/policy/documents": () => json(200, {}),
  });
  await assert.rejects(siloFetch(fetcher)(`${base}/api/v2/admin/policy/documents`, { signal: controller.signal }), /aborted/);
  assert.deepEqual(calls, ["/api/v2/policy/capability"]);
});

test("capability check forwards the caller's authorization header", async () => {
  let seen: string | null = null;
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (new URL(String(input)).pathname === "/api/v2/policy/capability") {
      seen = new Headers(init?.headers).get("authorization");
      return json(200, { editor_available: true });
    }
    return json(200, { items: [] });
  }) as typeof fetch;
  await siloFetch(fetcher)(`${base}/api/v2/admin/policy/documents`, { headers: { authorization: "Bearer handle" } });
  assert.equal(seen, "Bearer handle");
});

test("admin policy calls proceed when the editor is available or the check fails", async () => {
  for (const capability of [() => json(200, { editor_available: true }), () => json(500, {}), () => { throw new TypeError("network"); }]) {
    const { fetcher, calls } = fake({
      "/api/v2/policy/capability": capability,
      "/api/v2/admin/policy/documents": () => json(200, { items: [] }),
    });
    const response = await siloFetch(fetcher)(`${base}/api/v2/admin/policy/documents`);
    assert.equal(response.status, 200);
    assert.deepEqual(calls, ["/api/v2/policy/capability", "/api/v2/admin/policy/documents"]);
  }
});

test("other paths skip the capability check", async () => {
  const { fetcher, calls } = fake({ "/api/v2/policy/capability": () => json(200, { editor_available: false }), "/api/v2/admin/users/policy-defaults": () => json(200, {}) });
  await siloFetch(fetcher)(`${base}/api/v2/admin/users/policy-defaults`);
  assert.deepEqual(calls, ["/api/v2/admin/users/policy-defaults"]);
});
