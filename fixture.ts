/** A small Silo-shaped document, shared by the spec and tool tests. */
import type { JsonObject } from "./spec.ts";

export const document: JsonObject = {
  openapi: "3.1.0",
  info: { title: "Silo", version: "2" },
  security: [{ bearerAuth: [] }],
  paths: {
    "/api/v2/libraries": {
      parameters: [
        { name: "X-Profile-Id", in: "header", schema: { type: "string" } },
      ],
      get: {
        operationId: "listLibraries",
        summary: "List libraries\nOne line per library.",
        description: "Lists every library the account can see.",
        tags: ["libraries"],
        parameters: [
          { name: "limit", in: "query", schema: { type: "integer", minimum: 1 } },
          {
            name: "kind",
            in: "query",
            required: true,
            description: "Library kind",
            schema: { $ref: "#/components/schemas/Kind" },
          },
          { name: "includeHidden", in: "query", schema: { type: "boolean" } },
        ],
        responses: {
          "200": { content: { "application/json": { schema: { type: "array" } } } },
        },
      },
      post: {
        operationId: "createLibrary",
        summary: "Create a library",
        tags: ["libraries"],
        requestBody: {
          required: true,
          content: {
            "application/json": { schema: { $ref: "#/components/schemas/LibraryDraft" } },
          },
        },
        responses: {
          "201": { content: { "application/json": { schema: { type: "object" } } } },
        },
      },
    },
    "/api/v2/libraries/{libraryId}/scan": {
      delete: {
        operationId: "deleteScan",
        summary: "Cancel a scan",
        tags: ["libraries", "scan"],
        parameters: [
          { name: "libraryId", in: "path", required: true, schema: { type: "string" } },
          { name: "body", in: "query", schema: { type: "string" } },
        ],
        responses: { "204": {} },
      },
    },
    "/api/v2/health": {
      get: {
        summary: "Health",
        tags: ["admin"],
        security: [],
        responses: { "200": { content: { "text/plain": {} } } },
      },
    },
  },
  components: {
    schemas: {
      Kind: { type: "string", enum: ["movies", "tv"] },
      LibraryDraft: {
        type: "object",
        required: ["name"],
        properties: { name: { type: "string" } },
      },
    },
  },
};
