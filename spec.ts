// The Silo compact surface reads the published OpenAPI document instead of compiling one tool per
// operation. Everything here is pure: parsing, search, describe and request building. The document
// enters through spec-store.ts, which keeps one cached revision.
//
// Structure and naming follow silo-server-mcp's `server.py` compact mode: operations are addressed
// by operationId, path/query parameters travel under their declared names, and `body`/`headers`
// are the only reserved argument names.

export const httpMethods = ["get", "post", "put", "patch", "delete", "head", "options"] as const;
export type HttpMethod = (typeof httpMethods)[number];
export type JsonObject = Record<string, unknown>;

export interface SiloParameter {
  readonly name: string;
  readonly in: "path" | "query" | "header";
  readonly required: boolean;
  readonly description: string;
  readonly schema: JsonObject;
}

export interface SiloRequestBody {
  readonly required: boolean;
  readonly contentType: string;
  readonly schema: JsonObject;
}

export interface SiloOperation {
  readonly operationId: string;
  readonly method: HttpMethod;
  readonly path: string;
  readonly tag: string;
  readonly tags: readonly string[];
  readonly summary: string;
  readonly description: string;
  readonly parameters: readonly SiloParameter[];
  readonly requestBody?: SiloRequestBody;
  readonly requiresAuth: boolean;
  readonly responseTypes: readonly string[];
}

export interface SiloSpec {
  readonly document: JsonObject;
  readonly operations: readonly SiloOperation[];
}

/** What `silo_search_operations` lists, and all the search cache holds. */
export interface OperationIndexEntry {
  readonly operationId: string;
  readonly method: string;
  readonly path: string;
  readonly summary: string;
  readonly tag: string;
}

export interface SearchInput {
  readonly query?: string;
  readonly tag?: string;
  readonly method?: string;
  readonly limit?: number;
  readonly offset?: number;
}

export interface SearchResult {
  readonly total: number;
  readonly offset: number;
  readonly limit: number;
  readonly items: readonly OperationIndexEntry[];
}

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asArray = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);
const asString = (value: unknown): string => (typeof value === "string" ? value : "");
export const isJsonMedia = (contentType: string): boolean =>
  contentType === "application/json" || contentType.endsWith("+json");

const resolveRef = (document: JsonObject, ref: string): unknown => {
  if (!ref.startsWith("#/")) throw new Error(`Only local OpenAPI references are supported: ${ref}`);
  let node: unknown = document;
  for (const part of ref.slice(2).split("/")) {
    if (!isObject(node)) throw new Error(`OpenAPI reference does not resolve: ${ref}`);
    node = node[part.replace(/~1/g, "/").replace(/~0/g, "~")];
  }
  return node;
};

/** Resolve a top-level `$ref`, as path items, parameters and request bodies use. */
const shallow = (document: JsonObject, value: unknown): unknown => {
  const seen = new Set<string>();
  let node = value;
  while (isObject(node) && typeof node.$ref === "string") {
    const ref = node.$ref;
    if (seen.has(ref)) throw new Error(`Circular OpenAPI reference: ${ref}`);
    seen.add(ref);
    node = resolveRef(document, ref);
  }
  return node;
};

const maxRefDepth = 6;
const schemaNoise = new Set(["examples", "example", "$schema", "externalDocs", "xml", "discriminator"]);
const schemaBuckets = new Set(["properties", "patternProperties", "$defs", "definitions"]);

/** Inline local `$ref`s so a described operation is self-contained, as `server.py` does. */
export const deref = (
  document: JsonObject,
  value: unknown,
  depth = 0,
  stack: readonly string[] = [],
): unknown => {
  if (Array.isArray(value)) return value.map((item) => deref(document, item, depth, stack));
  if (!isObject(value)) return value;
  if (typeof value.$ref === "string") {
    const ref = value.$ref;
    if (stack.includes(ref) || depth >= maxRefDepth)
      return {
        type: "object",
        description: `(nested ${ref.split("/").pop()}; see silo_describe_operation or the spec)`,
      };
    const extra = Object.fromEntries(Object.entries(value).filter(([key]) => key !== "$ref"));
    const resolved = deref(document, resolveRef(document, ref), depth + 1, [...stack, ref]);
    if (!isObject(resolved)) return resolved;
    return Object.keys(extra).length === 0
      ? resolved
      : { ...resolved, ...(deref(document, extra, depth, stack) as JsonObject) };
  }
  const out: JsonObject = {};
  for (const [key, item] of Object.entries(value)) {
    if (schemaNoise.has(key) || key.startsWith("x-")) continue;
    out[key] =
      schemaBuckets.has(key) && isObject(item)
        ? Object.fromEntries(
            Object.entries(item).map(([name, schema]) => [name, deref(document, schema, depth, stack)]),
          )
        : deref(document, item, depth, stack);
  }
  return out;
};

const invalidPath = (path: string): boolean =>
  !path.startsWith("/") ||
  path.startsWith("//") ||
  /[?#\\]/.test(path) ||
  path.split("/").some((part) => part === "." || part === "..");

const uniqueId = (operation: JsonObject, method: HttpMethod, path: string, ids: Set<string>): string => {
  const raw =
    asString(operation.operationId) ||
    `${method}_${path.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "")}`;
  const base = raw.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64) || method;
  let id = base;
  let suffix = 2;
  while (ids.has(id)) id = `${base.slice(0, 60)}_${suffix++}`;
  ids.add(id);
  return id;
};

const readRequestBody = (document: JsonObject, value: unknown): SiloRequestBody | undefined => {
  const body = shallow(document, value);
  if (!isObject(body) || !isObject(body.content)) return undefined;
  const content = body.content;
  const contentType =
    ["application/json", "multipart/form-data", "application/octet-stream"].find((type) => type in content) ??
    Object.keys(content)[0];
  if (!contentType) return undefined;
  const media = content[contentType];
  const schema = isObject(media) && isObject(media.schema) ? media.schema : {};
  return { required: body.required === true, contentType, schema };
};

const readResponseTypes = (document: JsonObject, responses: unknown): readonly string[] => {
  if (!isObject(responses)) return [];
  const types = new Set<string>();
  for (const [code, response] of Object.entries(responses)) {
    if (!code.startsWith("2")) continue;
    const resolved = shallow(document, response);
    if (!isObject(resolved) || !isObject(resolved.content)) continue;
    for (const type of Object.keys(resolved.content)) types.add(type);
  }
  return [...types].sort();
};

const readOperation = (
  document: JsonObject,
  path: string,
  method: HttpMethod,
  operation: JsonObject,
  commonParameters: readonly unknown[],
  ids: Set<string>,
): SiloOperation => {
  const tags = asArray(operation.tags).filter(
    (tag): tag is string => typeof tag === "string" && tag.length > 0,
  );
  const parameters = new Map<string, SiloParameter>();
  for (const raw of [...commonParameters, ...asArray(operation.parameters)]) {
    const parameter = shallow(document, raw);
    if (!isObject(parameter)) continue;
    const name = asString(parameter.name);
    const location = asString(parameter.in);
    if (!name || (location !== "path" && location !== "query" && location !== "header")) continue;
    parameters.set(`${location} ${name}`, {
      name,
      in: location,
      required: parameter.required === true,
      description: asString(parameter.description),
      schema: isObject(parameter.schema) ? parameter.schema : {},
    });
  }
  const security = Array.isArray(operation.security)
    ? operation.security
    : Array.isArray(document.security)
      ? document.security
      : [];
  const requestBody = readRequestBody(document, operation.requestBody);
  return {
    operationId: uniqueId(operation, method, path, ids),
    method,
    path,
    tag: tags[0] ?? "untagged",
    tags,
    summary: asString(operation.summary),
    description: asString(operation.description),
    parameters: [...parameters.values()],
    ...(requestBody ? { requestBody } : {}),
    requiresAuth: security.length > 0,
    responseTypes: readResponseTypes(document, operation.responses),
  };
};

/** Every operation a Silo OpenAPI document declares, in document order. */
export const parseSpec = (document: JsonObject): SiloSpec => {
  if (!isObject(document.paths))
    throw new Error("The Silo OpenAPI document has no paths object.");
  const operations: SiloOperation[] = [];
  const ids = new Set<string>();
  for (const [path, rawItem] of Object.entries(document.paths)) {
    if (invalidPath(path)) throw new Error(`Invalid OpenAPI path: ${path}`);
    const item = shallow(document, rawItem);
    if (!isObject(item)) continue;
    const common = asArray(item.parameters);
    for (const method of httpMethods) {
      const operation = item[method];
      if (!isObject(operation)) continue;
      operations.push(readOperation(document, path, method, operation, common, ids));
    }
  }
  return { document, operations };
};

export const findOperation = (
  operations: readonly SiloOperation[],
  operationId: string,
): SiloOperation | undefined => operations.find((operation) => operation.operationId === operationId);

/** Unknown-id errors name near matches, so a typo does not need a second search round trip. */
export const unknownOperationMessage = (
  operations: readonly SiloOperation[],
  operationId: string,
): string => {
  const similar = operations
    .map((operation) => operation.operationId)
    .filter((id) => id.toLowerCase().includes(operationId.toLowerCase()))
    .slice(0, 8);
  return `Unknown operation '${operationId}'${similar.length ? `; similar: ${similar.join(", ")}` : ""}.`;
};

export const indexOf = (operations: readonly SiloOperation[]): readonly OperationIndexEntry[] =>
  operations.map((operation) => ({
    operationId: operation.operationId,
    method: operation.method.toUpperCase(),
    path: operation.path,
    summary: operation.summary,
    tag: operation.tag,
  }));

export const tagCounts = (
  entries: readonly OperationIndexEntry[],
): readonly { readonly tag: string; readonly count: number }[] => {
  const counts = new Map<string, number>();
  for (const entry of entries) counts.set(entry.tag, (counts.get(entry.tag) ?? 0) + 1);
  return [...counts.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([tag, count]) => ({ tag, count }));
};

const wholeNumber = (value: number | undefined, fallback: number): number =>
  typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback;

/**
 * Matches `server.py`: every whitespace-separated word must appear in the operationId, path,
 * summary or first tag. An empty query lists everything.
 */
export const searchOperations = (
  entries: readonly OperationIndexEntry[],
  input: SearchInput,
): SearchResult => {
  const words = asString(input.query).toLowerCase().split(/\s+/).filter(Boolean);
  const tag = input.tag;
  const method = asString(input.method).trim().toLowerCase();
  if (method && !(httpMethods as readonly string[]).includes(method))
    throw new Error(
      `Unknown method '${input.method}'. Use one of: ${httpMethods.map((m) => m.toUpperCase()).join(", ")}.`,
    );
  const limit = Math.min(Math.max(wholeNumber(input.limit, 25), 1), 100);
  const offset = Math.max(wholeNumber(input.offset, 0), 0);
  const hits = entries.filter((entry) => {
    if (tag && entry.tag !== tag) return false;
    if (method && entry.method.toLowerCase() !== method) return false;
    const haystack = `${entry.operationId} ${entry.path} ${entry.summary} ${entry.tag}`.toLowerCase();
    return words.every((word) => haystack.includes(word));
  });
  return { total: hits.length, offset, limit, items: hits.slice(offset, offset + limit) };
};

const reservedArguments = new Set(["body", "headers"]);

export interface ArgumentEntry {
  readonly key: string;
  readonly parameter: SiloParameter;
}

/** Path and query parameters by argument name; reserved and duplicate names are prefixed. */
export const argumentMap = (operation: SiloOperation): readonly ArgumentEntry[] => {
  const path = operation.parameters.filter((parameter) => parameter.in === "path");
  const query = operation.parameters.filter((parameter) => parameter.in === "query");
  const parameters = [...path, ...query];
  const entries: ArgumentEntry[] = [];
  const used = new Set<string>();
  for (const parameter of parameters) {
    let key = parameter.name;
    if (reservedArguments.has(key) || parameters.filter((other) => other.name === key).length > 1)
      key = `${parameter.in}_${key}`;
    while (used.has(key) || reservedArguments.has(key)) key = `param_${key}`;
    used.add(key);
    entries.push({ key, parameter });
  }
  return entries;
};

const headerParameters = (operation: SiloOperation): readonly SiloParameter[] =>
  operation.parameters.filter(
    (parameter) => parameter.in === "header" && parameter.name.toLowerCase() !== "authorization",
  );

const schemaProperty = (document: JsonObject, schema: JsonObject): JsonObject => {
  const resolved = deref(document, schema);
  return isObject(resolved) ? { ...resolved } : { type: "object" };
};

export const inputSchema = (spec: SiloSpec, operation: SiloOperation): JsonObject => {
  const properties: JsonObject = {};
  const required: string[] = [];
  for (const { key, parameter } of argumentMap(operation)) {
    const property = schemaProperty(spec.document, parameter.schema);
    if (parameter.description && property.description === undefined)
      property.description = parameter.description;
    properties[key] = property;
    if (parameter.required || parameter.in === "path") required.push(key);
  }
  if (operation.requestBody) {
    const property = schemaProperty(spec.document, operation.requestBody.schema);
    if (!isJsonMedia(operation.requestBody.contentType)) {
      property.description = [
        asString(property.description),
        `This operation expects ${operation.requestBody.contentType}; silo_call_operation can only send JSON bodies.`,
      ]
        .filter(Boolean)
        .join(" ");
    }
    properties.body = property;
    if (operation.requestBody.required) required.push("body");
  }
  const declared = headerParameters(operation);
  properties.headers = {
    type: "object",
    additionalProperties: { type: "string" },
    description:
      "Optional extra request headers, such as X-Profile-Id, X-Profile-Token, If-Match or Range." +
      (declared.length
        ? ` Declared here: ${declared
            .map((parameter) => parameter.name)
            .sort()
            .join(", ")}.`
        : ""),
  };
  return { type: "object", properties, required, additionalProperties: false };
};

export const describeOperation = (spec: SiloSpec, operation: SiloOperation): JsonObject => ({
  operation_id: operation.operationId,
  method: operation.method.toUpperCase(),
  path: operation.path,
  tag: operation.tag,
  summary: operation.summary,
  description: operation.description,
  requires_auth: operation.requiresAuth,
  response_types: operation.responseTypes,
  input_schema: inputSchema(spec, operation),
});

export const isReadMethod = (method: HttpMethod): boolean =>
  method === "get" || method === "head" || method === "options";

export const queryValue = (value: unknown): string => {
  if (typeof value === "boolean") return value ? "true" : "false";
  if (value === null || value === undefined) return "";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
};

export interface CallOptions {
  readonly baseUrl: string;
  readonly token?: string;
}

export interface BuiltCall {
  readonly url: URL;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body?: string;
}

const forbiddenHeaders = new Set([
  "authorization",
  "host",
  "connection",
  "content-length",
  "transfer-encoding",
  "proxy-authorization",
]);

// Headers `server.py` always permits, in addition to the operation's own declarations.
const safeHeaders = new Set([
  "x-profile-id",
  "x-profile-token",
  "if-match",
  "if-none-match",
  "if-range",
  "range",
  "if-modified-since",
  "if-unmodified-since",
]);

const readHeaders = (operation: SiloOperation, args: JsonObject): Record<string, string> => {
  const raw = args.headers;
  delete args.headers;
  if (raw === undefined) return {};
  if (!isObject(raw)) throw new Error("arguments.headers must be an object of string values.");
  const allowed = new Set([
    ...headerParameters(operation).map((parameter) => parameter.name.toLowerCase()),
    ...safeHeaders,
  ]);
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(raw)) {
    const lower = name.toLowerCase();
    if (typeof value !== "string") throw new Error(`Header ${name} must be a string.`);
    if (/[\r\n]/.test(name) || /[\r\n]/.test(value))
      throw new Error(`Header ${name} contains a newline.`);
    if (forbiddenHeaders.has(lower) || !allowed.has(lower))
      throw new Error(`Header is not permitted: ${name}`);
    headers[name] = value;
  }
  return headers;
};

/** Build the exact request `silo_call_operation` sends. Kept pure so tests need no network. */
export const buildCall = (
  operation: SiloOperation,
  rawArguments: Readonly<Record<string, unknown>>,
  options: CallOptions,
): BuiltCall => {
  const args: JsonObject = { ...rawArguments };
  const headers = readHeaders(operation, args);
  if (options.token) headers.authorization = `Bearer ${options.token}`;

  for (const parameter of headerParameters(operation)) {
    if (!parameter.required) continue;
    const present = Object.keys(headers).some(
      (name) => name.toLowerCase() === parameter.name.toLowerCase(),
    );
    if (!present) throw new Error(`Missing required header: ${parameter.name}.`);
  }

  const declared = argumentMap(operation);
  const missing = declared.filter(
    ({ key, parameter }) => parameter.required && !Object.hasOwn(args, key),
  );
  if (missing.length)
    throw new Error(
      `Missing required parameter(s): ${missing.map(({ parameter }) => parameter.name).join(", ")}.`,
    );

  const bodySupplied = Object.hasOwn(args, "body");
  const body = args.body;
  delete args.body;
  let payload: string | undefined;
  if (bodySupplied) {
    if (!operation.requestBody)
      throw new Error(`${operation.operationId} does not accept a request body.`);
    if (!isJsonMedia(operation.requestBody.contentType))
      throw new Error(
        `${operation.operationId} expects ${operation.requestBody.contentType}; silo_call_operation can only send JSON bodies.`,
      );
    payload = JSON.stringify(body ?? null);
    if (!Object.keys(headers).some((name) => name.toLowerCase() === "content-type"))
      headers["content-type"] = operation.requestBody.contentType;
  } else if (operation.requestBody?.required) {
    throw new Error(`Missing required body for ${operation.operationId}.`);
  }

  let path = operation.path;
  const query = new URLSearchParams();
  for (const { key, parameter } of declared) {
    if (!Object.hasOwn(args, key)) continue;
    const value = args[key];
    delete args[key];
    if (value === undefined || value === null) continue;
    if (parameter.in === "path") {
      const text = String(value);
      if (text === "." || text === "..") throw new Error(`Invalid path parameter: ${parameter.name}.`);
      path = path.replaceAll(`{${parameter.name}}`, encodeURIComponent(text));
    } else {
      for (const item of Array.isArray(value) ? value : [value])
        query.append(parameter.name, queryValue(item));
    }
  }

  const unknown = Object.keys(args);
  if (unknown.length)
    throw new Error(
      `Unknown argument(s) for ${operation.operationId}: ${unknown.join(", ")}. See silo_describe_operation.`,
    );
  const unfilled = [...path.matchAll(/\{([^{}]+)\}/g)].map((match) => match[1]);
  if (unfilled.length) throw new Error(`Missing path parameter(s): ${unfilled.join(", ")}.`);

  const url = new URL(`${options.baseUrl.replace(/\/+$/, "")}${path}`);
  query.forEach((value, name) => url.searchParams.append(name, value));
  return {
    url,
    method: operation.method.toUpperCase(),
    headers,
    ...(payload === undefined ? {} : { body: payload }),
  };
};
