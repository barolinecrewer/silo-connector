import {
  json,
  mutation,
  number,
  object,
  query,
  record,
  router,
  string,
  type Approval,
  type Infer,
  type MutationContext,
  type QueryContext,
  type RouterDeclaration,
} from "apps";
import type { SiloRequirements } from "./provider.js";
import { problemMessage, siloFetch } from "./silo-fetch.js";
import {
  buildCall,
  describeOperation,
  findOperation,
  isJsonMedia,
  isReadMethod,
  searchOperations,
  tagCounts,
  unknownOperationMessage,
  type JsonObject,
  type SiloOperation,
  type SiloSpec,
} from "./spec.js";
import type { SpecStore } from "./spec-store.js";

const maxChars = 60_000;
const maxInlineBytes = 1_048_576;

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const searchInput = object({
  query: string().optional(),
  tag: string({ description: "Exact tag, see silo_list_tags." }).optional(),
  method: string({ description: "HTTP method, one of GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS." }).optional(),
  limit: number({ description: "Page size, 1 to 100. Defaults to 25." }).optional(),
  offset: number({ description: "Matches to skip. Defaults to 0." }).optional(),
});

const describeInput = object({ operation_id: string() });

const callInput = object({
  operation_id: string(),
  arguments: record(json()).optional(),
});

export type SiloCallInput = Infer<typeof callInput>;

export interface CallOperationDeps {
  readonly store: SpecStore;
  readonly fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  readonly baseUrl: string;
  readonly token: string;
  readonly signal?: AbortSignal;
}

const clip = (text: string): string =>
  text.length > maxChars
    ? `${text.slice(0, maxChars)}\n[truncated ${text.length - maxChars} characters; narrow the request with query parameters such as limit/offset/fields]`
    : text;

const isTextMedia = (contentType: string): boolean =>
  contentType === "" ||
  contentType.startsWith("text/") ||
  isJsonMedia(contentType) ||
  contentType.endsWith("xml") ||
  contentType === "application/javascript" ||
  contentType === "application/x-subrip" ||
  contentType === "application/vnd.apple.mpegurl";

const responseHeaders = (response: Response): Record<string, string> => {
  const headers: Record<string, string> = {};
  for (const name of ["content-type", "content-length", "etag", "location", "link", "content-range", "retry-after"]) {
    const value = response.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  return headers;
};

// An event stream does not end, so sample it briefly instead of waiting for the host timeout.
const readEventStream = async (response: Response): Promise<string> => {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const timer = setTimeout(() => void reader.cancel().catch(() => {}), 5000);
  try {
    while (text.length < maxChars * 4) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += decoder.decode(chunk.value, { stream: true });
    }
  } catch {
    // A host cancellation still returns what arrived.
  } finally {
    clearTimeout(timer);
    void reader.cancel().catch(() => {});
  }
  return clip(text + decoder.decode());
};

const base64 = (buffer: ArrayBuffer): string => {
  let binary = "";
  const bytes = new Uint8Array(buffer);
  for (let offset = 0; offset < bytes.length; offset += 8192)
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  return btoa(binary);
};

const describeResult = async (response: Response, method: string): Promise<JsonObject> => {
  const headers = responseHeaders(response);
  if (method === "HEAD" || response.status === 204 || response.status === 205 || response.status === 304)
    return { status: response.status, headers };
  const contentType = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (contentType === "text/event-stream")
    return { status: response.status, headers, body: `${await readEventStream(response)}\n(event stream sampled for up to 5s)` };
  if (isJsonMedia(contentType)) {
    const text = await response.text();
    try {
      const body: unknown = text ? JSON.parse(text) : undefined;
      const serialized = body === undefined ? "" : JSON.stringify(body);
      return {
        status: response.status,
        headers,
        body: serialized.length > maxChars ? clip(serialized) : body,
      };
    } catch {
      return { status: response.status, headers, body: clip(text) };
    }
  }
  if (isTextMedia(contentType))
    return { status: response.status, headers, body: clip(await response.text()) };
  const buffer = await response.arrayBuffer();
  const bytes = buffer.byteLength;
  return {
    status: response.status,
    headers,
    body:
      bytes <= maxInlineBytes
        ? { base64: base64(buffer), contentType, bytes }
        : { omitted: true, contentType, bytes, reason: "Binary body over 1 MiB is not returned." },
  };
};

const statusLabel = (response: Response): string =>
  `Silo ${response.status}${response.statusText ? ` ${response.statusText}` : ""}`;

const errorFromResponse = async (response: Response): Promise<Error> => {
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (contentType.includes("json")) {
    const body = await response.json().catch(() => undefined);
    if (isObject(body)) {
      // siloFetch already rewrote a problem+json body to `{_tag, message}`; a raw problem body is
      // still formatted here so an unwrapped fetch relays the same status, type and field errors.
      if (typeof body.message === "string" && body.message) return new Error(body.message);
      if (body.type !== undefined || body.detail !== undefined)
        return new Error(problemMessage(response.status, body));
    }
    return new Error(
      `${statusLabel(response)}${body === undefined ? "" : `: ${JSON.stringify(body).slice(0, 2000)}`}`,
    );
  }
  const text = (await response.text().catch(() => "")).slice(0, 2000);
  return new Error(`${statusLabel(response)}${text ? `: ${text}` : ""}`);
};

const resolveOperation = (spec: SiloSpec, operationId: string): SiloOperation => {
  const operation = findOperation(spec.operations, operationId);
  if (!operation) throw new Error(unknownOperationMessage(spec.operations, operationId));
  return operation;
};

/** Reads run directly; anything else stops for human approval. */
export const callApproval = (store: SpecStore): Approval<SiloCallInput> => async ({ toolInput }) => {
  try {
    const spec = await store.spec();
    const operation = findOperation(spec.operations, toolInput.operation_id);
    // Unknown ids are approved so the call itself reports the typo and near matches; it cannot
    // execute anything. A failed load is treated the same way: the call fails with that error.
    return operation && !isReadMethod(operation.method) ? "user-approval" : "approved";
  } catch {
    return "approved";
  }
};

export const callOperation = async (
  deps: CallOperationDeps,
  input: SiloCallInput,
): Promise<JsonObject> => {
  const spec = await deps.store.spec();
  const operation = resolveOperation(spec, input.operation_id);
  const call = buildCall(operation, input.arguments ?? {}, {
    baseUrl: deps.baseUrl,
    token: deps.token,
  });
  const response = await deps.fetch(call.url, {
    method: call.method,
    headers: call.headers,
    ...(call.body === undefined ? {} : { body: call.body }),
    ...(deps.signal ? { signal: deps.signal } : {}),
  });
  // 304 is a successful conditional GET, as in `server.py`; other non-2xx statuses are errors.
  if (!response.ok && response.status !== 304) throw await errorFromResponse(response);
  return describeResult(response, call.method);
};

const instructions =
  "Silo media server API. Use silo_search_operations to find an operation, silo_describe_operation for its parameters, then silo_call_operation to run it. " +
  "Path and query parameters go in `arguments` by name; JSON request bodies go in `arguments.body`. " +
  "Reads run directly; every other method stops for approval. DELETE and admin operations change real data; confirm intent first.";

export const createSiloTools = (
  store: SpecStore,
  baseUrl: string,
): RouterDeclaration<QueryContext<SiloRequirements>, MutationContext<SiloRequirements>> =>
  router(
    {
      silo_search_operations: query(
        {
          description:
            "Search Silo API operations by keyword (matches operationId, path, summary, tag). Returns operationId, method, path and summary. Empty query lists everything (paged).",
          input: searchInput,
          annotations: { readOnlyHint: true, openWorldHint: false },
        },
        async (_context: QueryContext<SiloRequirements>, input) =>
          searchOperations(await store.index(), input),
      ),

      silo_list_tags: query(
        {
          description: "List Silo API tag groups with operation counts.",
          input: object({}),
          annotations: { readOnlyHint: true, openWorldHint: false },
        },
        async () => tagCounts(await store.index()),
      ),

      silo_describe_operation: query(
        {
          description:
            "Full description and input schema (path, query, body and headers) of one operation, by operationId.",
          input: describeInput,
          annotations: { readOnlyHint: true, openWorldHint: false },
        },
        async (_context: QueryContext<SiloRequirements>, input) => {
          const spec = await store.spec();
          return describeOperation(spec, resolveOperation(spec, input.operation_id));
        },
      ),

      silo_call_operation: mutation(
        {
          description:
            "Call any Silo API operation by operationId. `arguments` holds path and query parameters by name, plus optional `body` (JSON) and `headers`. Use silo_describe_operation first if unsure.",
          input: callInput,
          approval: callApproval(store),
          annotations: { openWorldHint: true, destructiveHint: true },
        },
        async (context: MutationContext<SiloRequirements>, input) =>
          callOperation(
            {
              store,
              fetch: siloFetch(context.fetch),
              baseUrl,
              token: context.app.accounts.service.fields.token,
              signal: context.signal,
            },
            input,
          ),
      ),
    },
    {
      title: "Silo API",
      description: "Silo media server: search, describe and call any OpenAPI operation.",
      instructions,
    },
  );
