// Silo answers errors with RFC 9457 application/problem+json, which the OpenAPI helper drops unless
// the body carries `_tag` and `message`. `siloFetch` rewrites problem bodies to that shape so every
// error relays Silo's status, type, detail and field errors; the compact call tool reads `message`
// directly. `problemPatch` still declares the shape on Silo's Problem schema for any future
// `liveOpenapiRouter` mount, and `problemMessage` is shared by both paths.
export const problemTag = "silo_problem";

export const problemPatch = {
  op: "replace" as const,
  path: "/components/schemas/Problem",
  value: {
    type: "object",
    required: ["_tag", "message"],
    properties: { _tag: { type: "string", const: problemTag }, message: { type: "string" } },
  },
};

const policyPrefix = "/api/v2/admin/policy/";
const maxProblemBytes = 65536; // the framework's own error-body limit

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

// Status and type first: the framework cuts ProviderError upstream messages to 1024 characters.
export const problemMessage = (status: number, problem: Record<string, unknown>): string => {
  const errors = Array.isArray(problem.errors)
    ? problem.errors.map((e: Record<string, unknown>) => [text(e?.location), text(e?.code)].filter(Boolean).join(" ") + (text(e?.detail) ? `: ${text(e?.detail)}` : ""))
    : [];
  const instance = text(problem.instance);
  return [
    `Silo ${status} ${text(problem.type) || "about:blank"}`,
    text(problem.detail),
    errors.length ? `errors: ${errors.join("; ")}` : "",
    instance ? `request ${instance}` : "",
  ].filter(Boolean).join(" | ").slice(0, 2000);
};

const cleanHeaders = (headers?: Headers): Headers => {
  const out = new Headers(headers);
  out.delete("content-length");
  out.delete("content-encoding");
  return out;
};

const problemResponse = (status: number, problem: Record<string, unknown>, headers?: Headers): Response => {
  const out = cleanHeaders(headers);
  out.set("content-type", "application/problem+json");
  return new Response(JSON.stringify({ _tag: problemTag, message: problemMessage(status, problem) }), { status, headers: out });
};

// Same bounds as the framework's own error-body read; undefined when over size, stalled or broken.
const readProblem = async (body: ReadableStream<Uint8Array>): Promise<string | undefined> => {
  const reader = body.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const read = async () => {
    const decoder = new TextDecoder();
    let text = "";
    let size = 0;
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      size += chunk.value.byteLength;
      if (size > maxProblemBytes) return undefined;
      text += decoder.decode(chunk.value, { stream: true });
    }
    return text + decoder.decode();
  };
  try {
    return await Promise.race([read(), new Promise<undefined>((resolve) => (timer = setTimeout(resolve, 2000, undefined)))]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
    reader.cancel().catch(() => {});
  }
};

// The framework always calls fetch(url, init). Any capability answer other than an explicit
// editor_available: false lets the call through, since Silo still enforces the setting itself.
const capability = async (fetcher: typeof fetch, url: URL, init?: RequestInit): Promise<Record<string, unknown> | undefined> => {
  const auth = new Headers(init?.headers).get("authorization");
  try {
    const response = await fetcher(new URL("/api/v2/policy/capability", url.origin), {
      headers: { accept: "application/json", ...(auth ? { authorization: auth } : {}) },
      redirect: "manual",
      signal: init?.signal ?? undefined,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return undefined;
    }
    const body = (await response.json()) as Record<string, unknown>;
    return body?.editor_available === false ? body : undefined;
  } catch {
    if (init?.signal?.aborted) throw init.signal.reason;
    return undefined;
  }
};

export const siloFetch = (fetcher: typeof fetch): typeof fetch =>
  (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const disabled = url.pathname.startsWith(policyPrefix) ? await capability(fetcher, url, init) : undefined;
    if (disabled)
      return problemResponse(403, {
        type: "https://siloserver.org/docs/api/v2/problems/policy_editor_disabled",
        detail: `GET /api/v2/policy/capability reports editor_available: false (enabled: ${String(disabled.enabled)}, state: ${String(disabled.state)}). The admin policy tools stay unavailable until a Silo admin enables the server setting policy.editor_enabled.`,
      });
    const response = await fetcher(input, init);
    if (response.status < 400 || !/^application\/problem\+json\s*(?:;|$)/i.test(response.headers.get("content-type") ?? "")) return response;
    if (!response.body || Number(response.headers.get("content-length")) > maxProblemBytes) return response;
    const raw = await readProblem(response.body);
    if (raw === undefined && init?.signal?.aborted) throw init.signal.reason;
    let problem: unknown;
    try {
      problem = JSON.parse(raw ?? "");
    } catch {}
    if (typeof problem !== "object" || problem === null || Array.isArray(problem))
      return new Response(raw ?? null, { status: response.status, statusText: response.statusText, headers: cleanHeaders(response.headers) });
    return problemResponse(response.status, problem as Record<string, unknown>, response.headers);
  }) as typeof fetch;
