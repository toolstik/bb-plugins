import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  cliCommand,
  defineCli,
  experimental_PluginRpcRefusal,
  PluginCliError,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import { reportSchema, tokenCostRpcContract } from "./contract";
import { openHistory } from "./history";
import { calculateCost } from "./pricing";
import { formatReport, type Usage } from "./report";

const exec = promisify(execFile);
const entryDir = dirname(fileURLToPath(import.meta.url));
const collector = join(basename(entryDir) === "dist" ? dirname(entryDir) : entryDir, "collector.py");
const scannerTimeoutMs = 65_000;
const scanMessages: Record<string, string> = {
  python_missing: "На сервере BB требуется Python 3.10 или новее.",
  scan_timeout: "Сбор данных занял слишком много времени. Выберите более короткий период.",
  scan_failed: "Сервер BB не смог прочитать локальные журналы.",
};

function parseEnd(value: string | undefined): string {
  if (value === undefined) return new Date().toISOString();
  const timestamp = Date.parse(value);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) ||
      !Number.isFinite(timestamp) ||
      new Date(value.slice(0, 10) + "T00:00:00Z").toISOString().slice(0, 10) !== value.slice(0, 10)) {
    throw new PluginCliError("Invalid report end time.", {
      code: "invalid_end",
      hint: "Use an ISO timestamp with an explicit timezone, such as 2026-12-22T14:39:00+03:00.",
    });
  }
  return new Date(timestamp).toISOString();
}

async function collectUsage(
  days: number,
  end: string,
  dataDir: string,
  signal?: AbortSignal,
): Promise<Usage> {
  const searchPath = [process.env.PATH, "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"]
    .filter(Boolean)
    .join(delimiter);
  let stdout: string;
  try {
    ({ stdout } = await exec("python3", [
      "-I", "-B", collector, "--days", String(days), "--end", end, "--bb-data-dir", dataDir,
    ], {
      env: {
        HOME: homedir(),
        PATH: searchPath,
        CODEX_HOME: process.env.CODEX_HOME,
        CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
        TZ: process.env.TZ,
      },
      encoding: "utf8",
      maxBuffer: 2 * 1024 * 1024,
      timeout: scannerTimeoutMs,
      signal,
    }));
  } catch (error) {
    signal?.throwIfAborted();
    const failure = error as NodeJS.ErrnoException & { killed?: boolean };
    if (failure.code === "ENOENT") {
      throw new PluginCliError("Python 3 is unavailable on the BB server.", {
        code: "python_missing",
        hint: "Install Python 3.10 or newer and add it to the BB server's PATH.",
      });
    }
    if (failure.killed) {
      throw new PluginCliError("The token scan exceeded its time limit.", {
        code: "scan_timeout",
        hint: "Use a shorter period with --days.",
      });
    }
    throw new PluginCliError("Could not read token usage on the BB server.", {
      code: "scan_failed",
      hint: "Check the local provider logs and that the packaged collector can run under Python 3.",
    });
  }
  return JSON.parse(stdout) as Usage;
}

export default function plugin(bb: BbPluginApi) {
  const history = openHistory(bb.storage);

  async function generateAndSave(days: number, end: string | undefined, signal?: AbortSignal) {
    const usage = await collectUsage(days, parseEnd(end), bb.server.experimental_dataDir, signal);
    const report = reportSchema.parse({ schemaVersion: 1, usage, estimate: calculateCost(usage) });
    signal?.throwIfAborted();
    return history.save(days, report);
  }

  async function generateFromApp(days: number, signal: AbortSignal) {
    try {
      return await generateAndSave(days, undefined, signal);
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof PluginCliError && scanMessages[error.code]) {
        throw new Error(scanMessages[error.code], { cause: error });
      }
      throw error;
    }
  }

  bb.rpc.register(tokenCostRpcContract, {
    async report({ days }, { experimental_signal }) {
      return (await generateFromApp(days, experimental_signal)).report;
    },
    generate: ({ days }, { experimental_signal }) => generateFromApp(days, experimental_signal),
    history: ({ before }) => history.list(before),
    savedReport({ id }) {
      const saved = history.get(id);
      if (!saved) throw new experimental_PluginRpcRefusal({ code: "not_found", message: "Отчёт не найден." });
      return saved;
    },
  });

  bb.cli.register(defineCli({
    name: "token-cost",
    summary: "Estimate API costs from local provider token usage",
    commands: {},
    root: cliCommand({
      summary: "Show token usage and estimated API cost",
      options: {
        days: { type: "integer", min: 1, max: 366, default: 30, description: "Length of the rolling period in days (1-366, default 30)" },
        end: { type: "string", description: "Exclusive ISO timestamp with timezone (default now)" },
        json: { type: "boolean", description: "Emit machine-readable usage and cost details" },
      },
      async run({ options }, { signal }) {
        const { report } = await generateAndSave(options.days, options.end, signal);
        const stdout = options.json
          ? JSON.stringify(report, null, 2)
          : formatReport(report.usage, report.estimate);
        return { exitCode: 0, stdout: stdout + "\n" };
      },
    }),
  }));
}
