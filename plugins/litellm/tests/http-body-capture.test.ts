import { afterEach, expect, it } from "vitest";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { HttpBodyCapture, maxCapturedResponseBytes } from "../src/http-body-capture.js";

const threadId = "thr_23456789ab";
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

async function fixture(options: Partial<ConstructorParameters<typeof HttpBodyCapture>[0]> = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), "litellm-capture-"));
  directories.push(dataDir);
  const request = {
    dataDir, threadId, secrets: [], method: "POST", route: "/v1/messages",
    headers: new Headers({ "content-type": "application/json" }), ...options,
  };
  const root = join(dataDir, "http-diagnostics");
  return { request, root, directory: join(root, threadId), capture: new HttpBodyCapture(request) };
}

async function readDump(path: string) {
  return JSON.parse(await readFile(path, "utf8"));
}

it("preserves raw JSON requests and streamed SSE text in a private file", async () => {
  const requestBody = '\ufeff{ "model": "test-model", "messages": [] }\n';
  const sse = 'event: message_delta\r\ndata: {"text": "тест 🌱"}\r\n\r\ndata: [DONE]\n\n';
  const { capture, root, directory } = await fixture({ body: Buffer.from(requestBody) });
  await mkdir(root, { mode: 0o755 });
  await mkdir(directory, { mode: 0o755 });
  await chmod(root, 0o755);
  await chmod(directory, 0o755);

  capture.response(200, new Headers({ "content-type": "text/event-stream", "x-request-id": "req_ssebody" }));
  for (const byte of Buffer.from(sse)) capture.observe(Uint8Array.of(byte));
  const result = await capture.finish(true);

  expect(result).toEqual({ path: expect.any(String), complete: true, limited: false });
  expect(isAbsolute(result.path)).toBe(true);
  expect(dirname(result.path)).toBe(directory);
  expect(await readdir(directory)).toEqual([expect.stringMatching(/^[a-f0-9-]{36}\.json$/)]);
  expect((await stat(root)).mode & 0o777).toBe(0o700);
  expect((await stat(directory)).mode & 0o777).toBe(0o700);
  expect((await stat(result.path)).mode & 0o777).toBe(0o600);
  expect(await readDump(result.path)).toEqual({
    request: { method: "POST", route: "/v1/messages", headers: { "content-type": "application/json" }, body: requestBody },
    response: { status: 200, headers: { "content-type": "text/event-stream", "x-request-id": "req_ssebody" }, body: sse },
    complete: true, limited: false,
  });
});

it("redacts credentials from raw and escaped echoes in a non-2xx response", async () => {
  const key = 'corp-"key\\part/';
  const scoped = "scope.bridge-token";
  const bridge = "root-bridge-token";
  const escapedKey = JSON.stringify(key).slice(1, -1);
  const mixedKey = String.raw`\u0063orp-\u0022key\u005Cpart\/`;
  const errorBody = ` { "authorization": "Bearer ${mixedKey}", "tokens": ["${scoped}", "${bridge}"], "echo": "${escapedKey}" }\n`;
  const { capture } = await fixture({
    secrets: [key, scoped, bridge],
    headers: new Headers({ authorization: `Bearer ${key}`, "x-api-key": key, "anthropic-beta": `test-${scoped}` }),
    body: Buffer.from(` {"echo":"${escapedKey}"}\n`),
  });
  capture.response(401, new Headers({
    authorization: "credential-from-upstream", "proxy-authenticate": "auth-challenge", "www-authenticate": "auth-domain",
    cookie: "request-cookie", "set-cookie": "response-cookie", "x-private-token": "upstream-token",
    "x-request-id": `req_${bridge}`, "content-type": "application/json",
  }));
  const bytes = Buffer.from(errorBody);
  capture.observe(bytes.subarray(0, 40));
  capture.observe(bytes.subarray(40));
  const result = await capture.finish(true);
  const raw = await readFile(result.path, "utf8");

  for (const secret of [key, escapedKey, mixedKey, scoped, bridge, "credential-from-upstream", "auth-challenge",
    "auth-domain", "request-cookie", "response-cookie", "upstream-token"]) {
    expect(raw).not.toContain(secret);
    expect(raw).not.toContain(JSON.stringify(secret).slice(1, -1));
  }
  expect(JSON.parse(raw)).toEqual({
    request: { method: "POST", route: "/v1/messages", headers: { "anthropic-beta": "test-[REDACTED]" }, body: ' {"echo":"[REDACTED]"}\n' },
    response: {
      status: 401, headers: { "content-type": "application/json", "x-request-id": "req_[REDACTED]" },
      body: ' { "authorization": "Bearer [REDACTED]", "tokens": ["[REDACTED]", "[REDACTED]"], "echo": "[REDACTED]" }\n',
    },
    complete: true, limited: false,
  });
});

it("writes one file per request when captures and finalizers overlap", async () => {
  const { capture, request, directory } = await fixture({ secrets: ['corp-"secret'] });
  const failed = new HttpBodyCapture(request);
  capture.response(200, new Headers({ "content-type": "text/event-stream" }));
  capture.observe(Buffer.from(String.raw`data: {"echo":"corp-\u00`));
  const finalizing = capture.finish(false);
  const [partial, repeated, connectionFailure] = await Promise.all([finalizing, capture.finish(true), failed.finish(false)]);

  expect(partial).toEqual({ path: repeated.path, complete: false, limited: false });
  expect(connectionFailure.path).not.toBe(partial.path);
  expect(await readdir(directory)).toHaveLength(2);
  expect(await readDump(partial.path)).toMatchObject({ response: { body: 'data: {"echo":"[REDACTED]' }, complete: false, limited: false });
  expect(await readDump(connectionFailure.path)).toMatchObject({ response: { status: null, headers: {}, body: "" }, complete: false });
});

it("caps the retained response and redacts a credential cut by the limit", async () => {
  const { capture } = await fixture({ secrets: ["corp-secret"] });
  const block = Buffer.alloc(1024 * 1024, "x");
  const prefix = "corp-sec";
  capture.response(200, new Headers());
  for (let bytes = 0; bytes < maxCapturedResponseBytes - block.length; bytes += block.length) {
    capture.observe(block);
  }
  capture.observe(block.subarray(prefix.length));
  capture.observe(Buffer.from(`${prefix}ret beyond limit`));
  capture.observe(Buffer.from("ignored"));
  const result = await capture.finish(true);
  const record = await readDump(result.path);

  expect(result).toEqual({ path: expect.any(String), complete: false, limited: true });
  expect(record).toMatchObject({ complete: false, limited: true });
  expect(record.response.body).toHaveLength(maxCapturedResponseBytes - prefix.length + "[REDACTED]".length);
  expect(record.response.body.slice(-20)).toBe("xxxxxxxxxx[REDACTED]");
});

it("refuses traversal inputs and symlinked capture directories", async () => {
  const { capture, request, root } = await fixture();
  expect(() => new HttpBodyCapture({ ...request, route: "/v1/messages?token=hidden" })).toThrow(/route/);
  expect(() => new HttpBodyCapture({ ...request, threadId: "../other" })).toThrow(/thread ID/);
  const elsewhere = join(request.dataDir, "other");
  await mkdir(elsewhere);
  await symlink(elsewhere, root, "dir");
  await expect(capture.finish(false)).rejects.toThrow();
  expect(await readdir(elsewhere)).toEqual([]);
});
