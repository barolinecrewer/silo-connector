import { array, object, string, type AppCache } from "apps";
import { indexOf, parseSpec, type JsonObject, type OperationIndexEntry, type SiloSpec } from "./spec.js";

export type Fetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface SpecStore {
  /** Search and tag listings: small enough for one cache entry, so they skip the full document. */
  readonly index: () => Promise<readonly OperationIndexEntry[]>;
  /** The full parsed document, built only when an operation is described or called. */
  readonly spec: () => Promise<SiloSpec>;
}

export interface SpecStoreOptions {
  readonly cache: AppCache;
  readonly fetch: Fetcher;
  readonly signal?: AbortSignal;
  readonly url: string;
  /** Cache freshness in milliseconds; the document changes when Silo redeploys. */
  readonly freshFor?: number;
  readonly staleFor?: number;
}

// The raw Silo document is ~8 MB, over the cache's 2 MB per-entry limit, so it is never a cache
// value. Instead the index (id, method, path, summary, tag) is cached and the full document lives
// in an isolate-level memo: one revision per isolate, shared by search, describe and call, and
// shared by the approval policy so it classifies the same revision the call uses.
let documentMemo: { readonly url: string; readonly spec: SiloSpec; readonly at: number } | undefined;
let documentLoad: { readonly url: string; readonly promise: Promise<SiloSpec> } | undefined;
const documentFreshFor = 5 * 60 * 1000;

const indexSchema = array(
  object({
    operationId: string(),
    method: string(),
    path: string(),
    summary: string(),
    tag: string(),
  }),
);

export const fetchSpec = async (
  url: string,
  fetcher: Fetcher,
  signal?: AbortSignal,
): Promise<SiloSpec> => {
  const response = await fetcher(url, {
    headers: { accept: "application/json" },
    ...(signal ? { signal } : {}),
  });
  if (!response.ok)
    throw new Error(
      `The Silo OpenAPI document at ${url} returned ${response.status} ${response.statusText}.`,
    );
  const document = (await response.json()) as unknown;
  if (typeof document !== "object" || document === null || Array.isArray(document))
    throw new Error(`The Silo OpenAPI document at ${url} is not a JSON object.`);
  return parseSpec(document as JsonObject);
};

export const createSpecStore = (options: SpecStoreOptions): SpecStore => {
  const remember = (spec: SiloSpec): void => {
    documentMemo = { url: options.url, spec, at: Date.now() };
  };

  const index = (): Promise<readonly OperationIndexEntry[]> =>
    options.cache.get({
      key: ["silo-openapi-index", "v2", options.url],
      schema: indexSchema,
      freshFor: options.freshFor ?? documentFreshFor,
      staleFor: options.staleFor ?? 2 * documentFreshFor,
      load: async ({ fetch, signal }) => {
        const spec = await fetchSpec(options.url, fetch, signal);
        remember(spec);
        return [...indexOf(spec.operations)];
      },
    });

  const spec = (): Promise<SiloSpec> => {
    const memo = documentMemo;
    if (memo && memo.url === options.url && Date.now() - memo.at < documentFreshFor)
      return Promise.resolve(memo.spec);
    if (documentLoad?.url === options.url) return documentLoad.promise;
    const load = async (): Promise<SiloSpec> => {
      try {
        const loaded = await fetchSpec(options.url, options.fetch, options.signal);
        remember(loaded);
        return loaded;
      } finally {
        if (documentLoad?.url === options.url) documentLoad = undefined;
      }
    };
    const promise = load();
    documentLoad = { url: options.url, promise };
    return promise;
  };

  return { index, spec };
};
