import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, mkdir, open, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { bbThreadId } from "./stream-diagnostics-contract.js";

export const maxCapturedResponseBytes = 32 * 1024 * 1024;
const blockBytes = 256 * 1024;
const routes = new Set([
  "/v1/messages", "/v1/messages/count_tokens", "/v1/responses", "/v1/responses/compact",
  "/v1/chat/completions", "/v1/models",
]);
const safeHeaders = [
  "accept", "anthropic-beta", "anthropic-version", "cache-control", "content-encoding", "content-length",
  "content-type", "openai-beta", "request-id", "retry-after", "x-litellm-call-id", "x-litellm-version", "x-request-id",
];
const redacted = "[REDACTED]";
const endOfText = String.raw`(?![\s\S])`;
const hasText = String.raw`(?=[\s\S])`;

type CaptureRequest = {
  dataDir: string;
  threadId: string;
  secrets: readonly string[];
  method: string;
  route: string;
  headers: Headers;
  body?: Uint8Array;
};

type CaptureResult = { path: string; complete: boolean; limited: boolean };

function literalPattern(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function jsonCharacterPattern(character: string): { full: string; partial: string } {
  const digits = Array.from(character.charCodeAt(0).toString(16).padStart(4, "0"), digit =>
    /[a-f]/.test(digit) ? `[${digit}${digit.toUpperCase()}]` : digit);
  const unicode = String.raw`\\u` + digits.join("");
  const shortEscape = character === "/" ? String.raw`\/` : JSON.stringify(character).slice(1, -1);
  const forms = [unicode];
  if (shortEscape.length === 2 && shortEscape.startsWith("\\")) forms.push(literalPattern(shortEscape));
  if (character >= " " && character !== '"' && character !== "\\") forms.push(literalPattern(character));

  // An aborted response can end inside any of the escape spellings.
  const partial = String.raw`\\` + ["u", ...digits.slice(0, -1)].reduceRight((suffix, digit) => `(?:${digit}${suffix})?`, "");
  return { full: `(?:${forms.join("|")})`, partial };
}

class SecretRedactor {
  private readonly full?: RegExp;
  private readonly suffix?: RegExp;
  private readonly suffixLength: number;

  constructor(values: readonly string[]) {
    const secrets = [...new Set(values.filter(Boolean))].sort((a, b) => b.length - a.length);
    this.suffixLength = (secrets[0]?.length ?? 0) * 6;
    if (!secrets.length) return;

    const full: string[] = [];
    const suffix: string[] = [];
    for (const secret of secrets) {
      const characters = secret.split("");
      const json = characters.map(jsonCharacterPattern);
      full.push(json.map(unit => unit.full).join(""), literalPattern(secret));
      suffix.push(
        characters.map(unit => `(?:${literalPattern(unit)}|${endOfText})`).join(""),
        json.map(unit => `(?:${unit.full}|${unit.partial}${endOfText}|${endOfText})`).join(""),
      );
    }
    this.full = new RegExp(full.join("|"), "g");
    this.suffix = new RegExp(`${hasText}(?:${suffix.join("|")})${endOfText}`);
  }

  headers(headers: Headers): Record<string, string> {
    const safe: Record<string, string> = {};
    for (const name of safeHeaders) {
      const value = headers.get(name);
      if (value !== null) safe[name] = this.full ? value.replace(this.full, redacted) : value;
    }
    return safe;
  }

  *body(text: string, incomplete = false): Generator<string> {
    const tailStart = Math.max(0, text.length - this.suffixLength);
    const suffix = incomplete ? this.suffix?.exec(text.slice(tailStart)) : undefined;
    const end = suffix ? tailStart + suffix.index : text.length;
    let start = 0;
    yield '"';
    for (const match of this.full ? text.matchAll(this.full) : []) {
      if (match.index >= end) break;
      yield* jsonStringContents(text, start, match.index);
      yield redacted;
      start = match.index + match[0].length;
    }
    yield* jsonStringContents(text, start, end);
    if (suffix && start <= end) yield redacted;
    yield '"';
  }
}

function* jsonStringContents(text: string, start: number, end: number): Generator<string> {
  const chunkLength = 64 * 1024;
  for (let index = start; index < end; index += chunkLength) {
    yield JSON.stringify(text.slice(index, Math.min(index + chunkLength, end))).slice(1, -1);
  }
}

function* batchWrites(parts: Iterable<string>): Generator<string> {
  const batch: string[] = [];
  let size = 0;
  for (const part of parts) {
    batch.push(part);
    size += part.length;
    if (size >= 64 * 1024) {
      yield batch.join("");
      batch.length = 0;
      size = 0;
    }
  }
  if (batch.length) yield batch.join("");
}

async function ensurePrivateDirectory(path: string): Promise<void> {
  try {
    await mkdir(path, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const directory = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    if (((await directory.stat()).mode & 0o7777) !== 0o700) await directory.chmod(0o700);
  } finally {
    await directory.close();
  }
}

export class HttpBodyCapture {
  private readonly directory: string;
  private readonly request: { method: string; route: string; headers: Record<string, string>; body: string };
  private readonly redactor: SecretRedactor;
  private responseStatus: number | null = null;
  private responseHeaders: Record<string, string> = {};
  private readonly blocks: Buffer[] = [];
  private size = 0;
  private limited = false;
  private result?: Promise<CaptureResult>;

  constructor({ dataDir, threadId, secrets, method, route, headers, body }: CaptureRequest) {
    if (!bbThreadId.safeParse(threadId).success) throw new Error("Invalid LiteLLM capture thread ID.");
    if (!routes.has(route) || method !== (route === "/v1/models" ? "GET" : "POST")) {
      throw new Error("Invalid LiteLLM capture route or method.");
    }
    this.directory = resolve(dataDir, "http-diagnostics", threadId);
    this.redactor = new SecretRedactor(secrets);
    this.request = {
      method, route, headers: this.redactor.headers(headers), body: new TextDecoder("utf-8", { ignoreBOM: true }).decode(body),
    };
  }

  response(status: number, headers: Headers): void {
    if (this.result) return;
    if (!Number.isInteger(status) || status < 100 || status > 599) throw new Error("Invalid LiteLLM capture status.");
    this.responseHeaders = this.redactor.headers(headers);
    this.responseStatus = status;
  }

  observe(chunk: Uint8Array): void {
    if (this.result || this.limited) return;
    const accepted = Math.min(chunk.byteLength, maxCapturedResponseBytes - this.size);
    for (let offset = 0; offset < accepted;) {
      const blockOffset = this.size % blockBytes;
      if (!blockOffset) this.blocks.push(Buffer.alloc(blockBytes));
      const length = Math.min(accepted - offset, blockBytes - blockOffset);
      this.blocks.at(-1)!.set(chunk.subarray(offset, offset + length), blockOffset);
      offset += length;
      this.size += length;
    }
    this.limited = accepted < chunk.byteLength;
  }

  finish(responseComplete: boolean): Promise<CaptureResult> {
    return this.result ??= this.write(responseComplete);
  }

  private async write(responseComplete: boolean): Promise<CaptureResult> {
    const complete = responseComplete && this.responseStatus !== null && !this.limited;
    const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
    const text = this.blocks.map((block, index) => {
      const used = Math.min(blockBytes, this.size - index * blockBytes);
      return decoder.decode(block.subarray(0, used), { stream: true });
    });
    this.blocks.length = 0;
    if (complete) text.push(decoder.decode());

    const root = dirname(this.directory);
    const path = join(this.directory, `${randomUUID()}.json`);
    const pending = `${path}.tmp`;
    await mkdir(dirname(root), { recursive: true, mode: 0o700 });
    await ensurePrivateDirectory(root);
    await ensurePrivateDirectory(this.directory);
    const file = await open(pending, "wx", 0o600);
    try {
      try {
        await file.chmod(0o600);
        await file.writeFile(batchWrites(this.dump(text.join(""), complete)), "utf8");
      } finally {
        await file.close();
      }
      await link(pending, path);
    } finally {
      await unlink(pending);
    }
    return { path, complete, limited: this.limited };
  }

  private *dump(body: string, complete: boolean): Generator<string> {
    const { body: requestBody, ...request } = this.request;
    yield `{"request":${JSON.stringify(request).slice(0, -1)},"body":`;
    yield* this.redactor.body(requestBody);
    yield `},"response":{"status":${this.responseStatus},"headers":${JSON.stringify(this.responseHeaders)},"body":`;
    yield* this.redactor.body(body, !complete);
    yield `},"complete":${complete},"limited":${this.limited}}\n`;
  }
}
