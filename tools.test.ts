// Run: node --import ./ts-hooks.ts --test
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AppCache, CacheGetOptions } from "apps";
import { document } from "./fixture.ts";
import { siloFetch } from "./silo-fetch.ts";
import { indexOf, parseSpec, type SiloSpec } from "./spec.ts";
import { createSpecStore, type SpecStore } from "./spec-store.ts";
import { callApproval, callOperation } from "./tools.ts";

const spec = parseSpec(document);
const baseUrl = "https://silo.milopolis.org";

const store = (loaded: SiloSpec): SpecStore => ({
  index: async () => indexOf(loaded.operations),
  spec: async () => loaded,
});

const approvalOf = (operationId: string) => {
  const approve = callApproval(store(spec));
  return approve({
    toolName: "silo_call_operation",
    toolInput: { operation_id: operationId },
    signal: new AbortController().signal,
  });
};

test("GET, HEAD and OPTIONS are approved; writes ask the user", async () => {
  assert.equal(await approvalOf("listLibraries"), "approved");
  assert.equal(await approvalOf("createLibrary"), "user-approval");
  assert.equal(await approvalOf("deleteScan"), "user-approval");
  // An unknown id is approved so the call reports the typo; nothing can execute.
  assert.equal(await approvalOf("nope"), "approved");
});

test("a write approval follows the operation's method, not the tool kind", async () => {
  const getOnly = parseSpec({
    paths: {
      "/api/v2/things": { get: { operationId: "listThings", responses: { "200": {} } } },
    },
  });
  assert.equal(await callApproval(store(getOnly))({
    toolName: "silo_call_operation",
    toolInput: { operation_id: "listThings" },
    signal: new AbortController().signal,
  }), "approved");
});

test("callOperation sends the built request and returns the parsed body", async () => {
  const seen: { url: string; method?: string; headers?: Record<string, string>; body?: BodyInit | null }[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    seen.push({ url: String(input), method: init?.method, headers, body: init?.body });
    return new Response(JSON.stringify({ id: "lib-1", name: "Films" }), {
      status: 201,
      headers: { "content-type": "application/json", etag: '"v1"' },
    });
  }) as typeof fetch;

  const result = await callOperation(
    { store: store(spec), fetch: siloFetch(fetcher), baseUrl, token: "handle" },
    { operation_id: "createLibrary", arguments: { body: { name: "Films" } } },
  );

  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.method, "POST");
  assert.equal(seen[0]?.url, "https://silo.milopolis.org/api/v2/libraries");
  assert.equal(seen[0]?.headers?.authorization, "Bearer handle");
  assert.equal(seen[0]?.headers?.["content-type"], "application/json");
  assert.equal(seen[0]?.body, JSON.stringify({ name: "Films" }));
  assert.equal(result.status, 201);
  assert.deepEqual(result.body, { id: "lib-1", name: "Films" });
  assert.deepEqual(result.headers, { "content-type": "application/json", etag: '"v1"' });
});

test("problem+json errors relay status, type, detail and field errors", async () => {
  const calls: string[] = [];
  const fetcher = (async (input: string | URL | Request) => {
    calls.push(String(input));
    return new Response(
      JSON.stringify({
        type: "https://siloserver.org/docs/api/v2/problems/validation_failed",
        title: "Unprocessable Entity",
        status: 422,
        detail: "The request did not pass validation; see errors.",
        errors: [{ location: "body.name", code: "required", detail: "name is required" }],
        instance: "urn:silo:request:1",
      }),
      { status: 422, headers: { "content-type": "application/problem+json; charset=utf-8" } },
    );
  }) as typeof fetch;

  await assert.rejects(
    callOperation(
      { store: store(spec), fetch: siloFetch(fetcher), baseUrl, token: "handle" },
      { operation_id: "createLibrary", arguments: { body: { name: "" } } },
    ),
    (error: Error) => {
      assert.match(error.message, /^Silo 422 https:\/\/siloserver\.org\/docs\/api\/v2\/problems\/validation_failed/);
      assert.match(error.message, /The request did not pass validation/);
      assert.match(error.message, /errors: body\.name required: name is required/);
      assert.match(error.message, /request urn:silo:request:1/);
      return true;
    },
  );
  assert.deepEqual(calls, ["https://silo.milopolis.org/api/v2/libraries"]);
});

test("non-problem errors keep their status and body", async () => {
  const fetcher = (async () =>
    new Response("upstream unavailable", {
      status: 503,
      statusText: "Service Unavailable",
      headers: { "content-type": "text/plain" },
    })) as typeof fetch;
  await assert.rejects(
    callOperation(
      { store: store(spec), fetch: siloFetch(fetcher), baseUrl, token: "handle" },
      { operation_id: "listLibraries", arguments: { kind: "movies" } },
    ),
    (error: Error) => {
      assert.equal(error.message, "Silo 503 Service Unavailable: upstream unavailable");
      return true;
    },
  );
});

test("unknown operation ids fail before any request", async () => {
  let called = false;
  const fetcher = (async () => {
    called = true;
    return new Response("{}");
  }) as typeof fetch;
  await assert.rejects(
    callOperation(
      { store: store(spec), fetch: siloFetch(fetcher), baseUrl, token: "handle" },
      { operation_id: "nope" },
    ),
    /Unknown operation 'nope'/,
  );
  assert.equal(called, false);
});

/** A cache that always calls the loader, so the test isolates the in-memory memo. */
const loadingCache = (fetcher: typeof fetch): AppCache => {
  let cache: AppCache;
  const get = (async <A,>(options: CacheGetOptions<A>) =>
    options.load({ cache, fetch: fetcher, signal: new AbortController().signal })) as AppCache["get"];
  cache = {
    get,
    revalidate: get,
    read: async () => undefined,
    readMany: async () => [],
    write: async () => {},
    invalidate: async () => {},
    forAccount: () => cache,
  };
  return cache;
};

test("the index load warms one document revision for search, describe and call", async () => {
  const url = "https://silo.example.test/openapi-warm.json";
  let fetches = 0;
  const fetcher = (async () => {
    fetches += 1;
    return new Response(JSON.stringify(document), {
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  const specStore = createSpecStore({
    cache: loadingCache(fetcher),
    fetch: fetcher,
    url,
  });

  const index = await specStore.index();
  assert.deepEqual(
    index.map((entry) => `${entry.method} ${entry.operationId}`),
    [
      "GET listLibraries",
      "POST createLibrary",
      "DELETE deleteScan",
      "GET get_api_v2_health",
    ],
  );
  const loaded = await specStore.spec();
  assert.equal(loaded.operations.length, 4);
  await specStore.spec();
  assert.equal(fetches, 1);
});

test("a describe on a cold isolate fetches the document once and reuses it", async () => {
  const url = "https://silo.example.test/openapi-cold.json";
  let fetches = 0;
  const fetcher = (async () => {
    fetches += 1;
    return new Response(JSON.stringify(document), {
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  const specStore = createSpecStore({
    cache: loadingCache(fetcher),
    fetch: fetcher,
    url,
  });
  await Promise.all([specStore.spec(), specStore.spec()]);
  await specStore.spec();
  assert.equal(fetches, 1);
});

test("a spec fetch failure names the URL and status", async () => {
  const url = "https://silo.example.test/openapi-broken.json";
  const fetcher = (async () => new Response("no", { status: 502, statusText: "Bad Gateway" })) as typeof fetch;
  const specStore = createSpecStore({ cache: loadingCache(fetcher), fetch: fetcher, url });
  await assert.rejects(specStore.spec(), /openapi-broken\.json returned 502 Bad Gateway/);
});
