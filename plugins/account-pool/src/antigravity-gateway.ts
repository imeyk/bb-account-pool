import { z } from "zod";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { AccountPoolHub } from "./hub.js";

const MAX_BODY_BYTES = 8 * 1024 * 1024;
const MAX_EVENT_BYTES = 4 * 1024 * 1024;
const jsonObject = z.record(z.string(), z.unknown());
const modelId = z.string().regex(/^[a-zA-Z0-9._-]{1,200}$/u);
const catalogSchema = z.object({ models: z.record(z.string(), jsonObject) });

async function boundedBody(response: Request | Response): Promise<string> {
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(parts).toString("utf8");
      length += value.byteLength;
      if (length > MAX_BODY_BYTES)
        throw new RangeError("Antigravity payload exceeds 8 MiB.");
      parts.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
}

function errorResponse(status: number, message: string): Response {
  return Response.json({ error: { code: status, message } }, { status });
}

function internalRequest(
  request: Request,
  route: string,
  body: object,
  stream = true,
): Request {
  const url = new URL(request.url);
  url.pathname = route;
  url.search = stream ? "" : "?stream=false";
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  headers.delete("x-bb-antigravity-session");
  headers.set("content-type", "application/json");
  return new Request(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: request.signal,
  });
}

function isPublicModel(entry: Record<string, unknown>): boolean {
  return (
    ![
      "disabled",
      "isInternal",
      "is_internal",
      "internal",
      "internalOnly",
      "internal_only",
    ].some((key) => entry[key] != null && entry[key] !== false) &&
    ![
      "authorized",
      "available",
      "enabled",
      "isEnabled",
      "is_enabled",
      "public",
      "isPublic",
      "is_public",
    ].some((key) => entry[key] != null && entry[key] !== true) &&
    (entry.visibility == null ||
      entry.visibility === "" ||
      entry.visibility === "PUBLIC" ||
      entry.visibility === "AUTHORIZED")
  );
}

export function geminiModelCatalog(payload: unknown): object {
  const catalog = catalogSchema.parse(payload);
  return {
    models: Object.entries(catalog.models).flatMap(([id, entry]) => {
      if (!modelId.safeParse(id).success || !isPublicModel(entry)) return [];
      const input =
        entry.inputTokenLimit ??
        entry.maxInputTokens ??
        entry.max_input_tokens ??
        entry.maxTokens ??
        entry.max_tokens;
      const output =
        entry.outputTokenLimit ??
        entry.maxOutputTokens ??
        entry.max_output_tokens;
      const positiveInteger = z.number().int().positive();
      const displayName = z
        .string()
        .min(1)
        .safeParse(entry.displayName ?? entry.display_name);
      return [
        {
          name: `models/${id}`,
          displayName: displayName.success ? displayName.data : id,
          ...(positiveInteger.safeParse(input).success
            ? { inputTokenLimit: input }
            : {}),
          ...(positiveInteger.safeParse(output).success
            ? { outputTokenLimit: output }
            : {}),
          supportedGenerationMethods: [
            "generateContent",
            "streamGenerateContent",
          ],
        },
      ];
    }),
  };
}

export function unwrapAntigravityStream(response: Response): Response {
  if (!response.ok) return response;
  if (
    response.body === null ||
    response.headers
      .get("content-type")
      ?.split(";", 1)[0]
      ?.trim()
      .toLowerCase() !== "text/event-stream"
  ) {
    void response.body?.cancel().catch(() => undefined);
    return errorResponse(
      502,
      "Antigravity returned a non-streaming response for a streaming request.",
    );
  }
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffered = "";
  let observed = false;
  const emit = (
    frame: string,
    controller: TransformStreamDefaultController<Uint8Array>,
  ) => {
    const lines = frame.split(/\r?\n/u);
    const data = lines
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n");
    if (data.length === 0) return;
    if (data === "[DONE]") {
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      return;
    }
    const envelope = jsonObject.parse(JSON.parse(data));
    const payload =
      envelope.error !== undefined
        ? envelope
        : jsonObject.parse(envelope.response);
    observed = true;
    const event = lines.find((line) => line.startsWith("event:"));
    controller.enqueue(
      encoder.encode(
        `${event ? `${event}\n` : ""}data: ${JSON.stringify(payload)}\n\n`,
      ),
    );
  };
  const process = (
    controller: TransformStreamDefaultController<Uint8Array>,
    final: boolean,
  ) => {
    let match = /\r?\n\r?\n/u.exec(buffered);
    while (match !== null) {
      if (match.index > MAX_EVENT_BYTES)
        throw new RangeError("Antigravity stream event is too large.");
      emit(buffered.slice(0, match.index), controller);
      buffered = buffered.slice(match.index + match[0].length);
      match = /\r?\n\r?\n/u.exec(buffered);
    }
    if (buffered.length > MAX_EVENT_BYTES)
      throw new RangeError("Antigravity stream event is too large.");
    if (final && buffered.trim()) emit(buffered, controller);
  };
  const stream = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        buffered += decoder.decode(chunk, { stream: true });
        process(controller, false);
      },
      flush(controller) {
        buffered += decoder.decode();
        process(controller, true);
        if (!observed)
          throw new Error("Antigravity stream ended without a model response.");
      },
    }),
  );
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  headers.set("content-type", "text/event-stream");
  headers.set("cache-control", "no-cache");
  return new Response(stream, { status: response.status, headers });
}

export function registerAntigravityGateway(
  bb: BbPluginApi,
  hub: AccountPoolHub,
): void {
  bb.http.route(
    "GET",
    "/antigravity/v1beta/models",
    async (context) => {
      if ((await hub.authenticate(context.req.raw)) === null)
        return errorResponse(401, "Invalid Account Pooler bearer token.");
      const response = await hub.handle(
        internalRequest(context.req.raw, "/antigravity/models", {}),
        "antigravity",
        "/antigravity/models",
      );
      if (!response.ok) return response;
      try {
        return Response.json(
          geminiModelCatalog(JSON.parse(await boundedBody(response))),
        );
      } catch {
        return errorResponse(
          502,
          "Antigravity returned an unreadable model catalog.",
        );
      }
    },
    { auth: "none" },
  );
  bb.http.route(
    "POST",
    "/antigravity/v1beta/models/",
    async (context) => {
      if ((await hub.authenticate(context.req.raw)) === null)
        return errorResponse(401, "Invalid Account Pooler bearer token.");
      const path = new URL(context.req.raw.url).pathname;
      const mounted = path.indexOf("/http/");
      const relative = mounted < 0 ? path : path.slice(mounted + 5);
      const prefix = "/antigravity/v1beta/models/";
      const action = relative.startsWith(prefix)
        ? relative.slice(prefix.length)
        : "";
      const match =
        /^([a-zA-Z0-9._-]{1,200}):(streamGenerateContent|generateContent)$/u.exec(
          action,
        );
      if (!match)
        return errorResponse(400, "Unsupported Antigravity model request.");
      let payload: Record<string, unknown>;
      try {
        payload = jsonObject.parse(
          JSON.parse(await boundedBody(context.req.raw)),
        );
      } catch (error) {
        return errorResponse(
          error instanceof RangeError ? 413 : 400,
          "Invalid Antigravity request body.",
        );
      }
      const stream = match[2] === "streamGenerateContent";
      const response = await hub.handle(
        internalRequest(
          context.req.raw,
          "/antigravity/generate",
          { model: match[1], request: payload },
          stream,
        ),
        "antigravity",
        "/antigravity/generate",
      );
      if (!response.ok) return response;
      if (stream) return unwrapAntigravityStream(response);
      try {
        const envelope = jsonObject.parse(
          JSON.parse(await boundedBody(response)),
        );
        return Response.json(jsonObject.parse(envelope.response));
      } catch {
        return errorResponse(
          502,
          "Antigravity returned an unreadable model response.",
        );
      }
    },
    { auth: "none", experimental_pathPrefix: true },
  );
}
