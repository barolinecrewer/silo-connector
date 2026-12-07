// Run: node --import ./ts-hooks.ts --test
import assert from "node:assert/strict";
import { test } from "node:test";
import { document } from "./fixture.ts";
import {
  buildCall,
  describeOperation,
  findOperation,
  indexOf,
  parseSpec,
  searchOperations,
  tagCounts,
  unknownOperationMessage,
} from "./spec.ts";

const spec = parseSpec(document);
const entries = indexOf(spec.operations);
const operation = (id: string) => {
  const found = findOperation(spec.operations, id);
  assert.ok(found, id);
  return found;
};

test("parsing names, tags, auth and response types follow the spec", () => {
  assert.deepEqual(
    spec.operations.map((item) => item.operationId),
    ["listLibraries", "createLibrary", "deleteScan", "get_api_v2_health"],
  );
  // No operationId: the method and path supply a stable one.
  const health = operation("get_api_v2_health");
  assert.equal(health.tag, "admin");
  assert.equal(health.method, "get");
  assert.equal(health.requiresAuth, false); // security: []
  assert.deepEqual(health.responseTypes, ["text/plain"]);
  const create = operation("createLibrary");
  assert.equal(create.tag, "libraries");
  assert.deepEqual(create.tags, ["libraries"]);
  assert.equal(create.requiresAuth, true); // inherited from the document
  assert.equal(create.requestBody?.contentType, "application/json");
  assert.equal(create.requestBody?.required, true);
});

test("search matches all words across id, path, summary and tag, and pages", () => {
  assert.equal(searchOperations(entries, { query: "librar" }).total, 3);
  assert.equal(searchOperations(entries, { query: "list librar" }).total, 1);
  assert.equal(searchOperations(entries, { query: "list" }).items[0]?.operationId, "listLibraries");
  assert.equal(searchOperations(entries, { query: "SCAN path" }).total, 0);
  assert.equal(searchOperations(entries, { query: "", tag: "libraries" }).total, 3);
  assert.equal(searchOperations(entries, { tag: "libraries", method: "delete" }).total, 1);

  const page = searchOperations(entries, { query: "", limit: 2, offset: 1 });
  assert.equal(page.total, 4);
  assert.equal(page.limit, 2);
  assert.deepEqual(
    page.items.map((item) => item.operationId),
    ["createLibrary", "deleteScan"],
  );
  // Bounds: page size is 1..100, offset is never negative.
  assert.equal(searchOperations(entries, { limit: 1000 }).limit, 100);
  assert.equal(searchOperations(entries, { limit: 0 }).limit, 1);
  assert.equal(searchOperations(entries, { offset: -5 }).offset, 0);
  assert.equal(searchOperations(entries, { limit: 2.9 }).limit, 2);
});

test("search rejects an unknown method instead of silently returning nothing", () => {
  assert.throws(() => searchOperations(entries, { method: "FETCH" }), /Unknown method 'FETCH'/);
});

test("tag counts are grouped and sorted", () => {
  assert.deepEqual(tagCounts(entries), [
    { tag: "admin", count: 1 },
    { tag: "libraries", count: 3 },
  ]);
});

test("describe returns path, query, body and header schemas", () => {
  const listed = describeOperation(spec, operation("listLibraries"));
  assert.equal(listed.method, "GET");
  assert.equal(listed.path, "/api/v2/libraries");
  assert.equal(listed.tag, "libraries");
  assert.equal(listed.requires_auth, true);
  const listSchema = listed.input_schema as {
    properties: Record<string, Record<string, unknown>>;
    required: string[];
    additionalProperties: boolean;
  };
  assert.deepEqual(listSchema.properties.kind, {
    type: "string",
    enum: ["movies", "tv"],
    description: "Library kind",
  });
  assert.deepEqual(listSchema.properties.limit, { type: "integer", minimum: 1 });
  assert.ok(listSchema.required.includes("kind"));
  assert.ok(!listSchema.required.includes("limit"));
  assert.equal(
    (listSchema.properties.headers as { additionalProperties: unknown }).additionalProperties !== undefined,
    true,
  );
  assert.match(String(listSchema.properties.headers?.description), /X-Profile-Id/);
  assert.equal(listSchema.additionalProperties, false);

  const createSchema = (describeOperation(spec, operation("createLibrary")) as {
    input_schema: { properties: Record<string, { properties?: Record<string, unknown> }>; required: string[] };
  }).input_schema;
  assert.deepEqual(createSchema.properties.body, {
    type: "object",
    required: ["name"],
    properties: { name: { type: "string" } },
  });
  assert.ok(createSchema.required.includes("body"));

  const deleteSchema = (describeOperation(spec, operation("deleteScan")) as {
    input_schema: { properties: Record<string, unknown>; required: string[] };
  }).input_schema;
  assert.ok("libraryId" in deleteSchema.properties);
  // A declared query parameter named `body` cannot shadow the reserved body argument.
  assert.ok("query_body" in deleteSchema.properties);
  assert.ok(deleteSchema.required.includes("libraryId"));
});

test("buildCall builds a GET with path, query, auth and extra headers", () => {
  const call = buildCall(
    operation("listLibraries"),
    { kind: "movies", limit: 5, includeHidden: true, headers: { "X-Profile-Id": "profile-1" } },
    { baseUrl: "https://silo.milopolis.org", token: "handle" },
  );
  assert.equal(call.method, "GET");
  assert.equal(call.url.pathname, "/api/v2/libraries");
  assert.equal(call.url.searchParams.get("kind"), "movies");
  assert.equal(call.url.searchParams.get("limit"), "5");
  assert.equal(call.url.searchParams.get("includeHidden"), "true");
  assert.equal(call.headers.authorization, "Bearer handle");
  assert.equal(call.headers["X-Profile-Id"], "profile-1");
  assert.equal(call.body, undefined);
});

test("buildCall builds a POST with a JSON body and content type", () => {
  const call = buildCall(
    operation("createLibrary"),
    { body: { name: "Films" } },
    { baseUrl: "https://silo.milopolis.org/", token: "handle" },
  );
  assert.equal(call.method, "POST");
  assert.equal(call.url.href, "https://silo.milopolis.org/api/v2/libraries");
  assert.equal(call.headers["content-type"], "application/json");
  assert.equal(call.body, JSON.stringify({ name: "Films" }));
});

test("buildCall substitutes and encodes path parameters", () => {
  const call = buildCall(
    operation("deleteScan"),
    { libraryId: "a b", query_body: "scan note" },
    { baseUrl: "https://silo.milopolis.org" },
  );
  assert.equal(call.method, "DELETE");
  assert.equal(call.url.pathname, "/api/v2/libraries/a%20b/scan");
  assert.equal(call.url.searchParams.get("body"), "scan note");
});

test("buildCall rejects missing, unknown and unsafe arguments", () => {
  const base = { baseUrl: "https://silo.milopolis.org" };
  assert.throws(
    () => buildCall(operation("listLibraries"), {}, base),
    /Missing required parameter\(s\): kind/,
  );
  assert.throws(
    () => buildCall(operation("listLibraries"), { kind: "movies", nope: 1 }, base),
    /Unknown argument\(s\).*nope/,
  );
  assert.throws(
    () => buildCall(operation("deleteScan"), { libraryId: "x", headers: { authorization: "x" } }, base),
    /Header is not permitted: authorization/,
  );
  assert.throws(
    () => buildCall(operation("deleteScan"), { libraryId: "x", headers: { "X-Other": "x" } }, base),
    /Header is not permitted: X-Other/,
  );
  assert.throws(
    () => buildCall(operation("deleteScan"), { libraryId: "x", headers: { "Range": "bytes=0-1\n" } }, base),
    /contains a newline/,
  );
  assert.throws(
    () => buildCall(operation("deleteScan"), { libraryId: "x", body: {} }, base),
    /does not accept a request body/,
  );
  assert.throws(
    () => buildCall(operation("createLibrary"), {}, base),
    /Missing required body/,
  );
});

test("unknown operation errors include near matches", () => {
  const message = unknownOperationMessage(spec.operations, "listLibrar");
  assert.match(message, /Unknown operation 'listLibrar'/);
  assert.match(message, /listLibraries/);
});
