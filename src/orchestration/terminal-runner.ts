import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { config } from "../config.js";
import { validateAllowedPath } from "../tools/path-guard.js";

const execFileAsync = promisify(execFile);

const SHELL_METACHAR_REGEX = /[&|;`^%><]/;
const SENSITIVE_ENV_KEY_REGEX = /(?:^|_)(?:TOKEN|KEY|SECRET|PASSWORD)$/i;

const BLOCKED_NODE_LONG_FLAGS = [
  "--eval",
  "--print",
  "--require",
  "--import",
  "--loader",
  "--experimental-loader",
  "--input-type",
  "--inspect",
  "--inspect-brk",
  "--inspect-port",
  "--inspect-wait",
] as const;

export interface TerminalExecutionOptions {
  command: string;
  args?: string[];
  cwd?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export interface TerminalExecutionResult {
  success: boolean;
  command: string;
  args: string[];
  cwd: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  error?: string;
}

/**
 * Remove variáveis de ambiente sensíveis antes de repassá-las a processos filhos.
 */
export function sanitizeChildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (SENSITIVE_ENV_KEY_REGEX.test(key) || key.toUpperCase() === "NODE_OPTIONS") continue;
    sanitized[key] = value;
  }
  return sanitized;
}

/**
 * Identifica o primeiro argumento contendo metacaracteres de shell não permitidos.
 * Exceção estrita: o valor imediatamente após '--prompt' em chamadas internas do 'agy'.
 */
export function findUnsafeShellArg(
  args: string[],
  canonicalCmd: string,
  isWindows: boolean = process.platform === "win32"
): string | null {
  const shouldCheck = isWindows || canonicalCmd === "npm" || canonicalCmd === "npx";
  if (!shouldCheck) return null;

  let skipNextPromptValue = false;
  for (const arg of args) {
    if (skipNextPromptValue) {
      skipNextPromptValue = false;
      continue;
    }

    if (canonicalCmd === "agy" && arg === "--prompt") {
      skipNextPromptValue = true;
      continue;
    }

    if (SHELL_METACHAR_REGEX.test(arg)) {
      return arg;
    }
  }

  return null;
}

/**
 * Identifica flags do executável Node.js capazes de avaliar ou injetar código arbitrário.
 */
export function findBlockedNodeFlag(args: string[]): string | null {
  for (const arg of args) {
    if (arg === "--") break;

    if (
      !arg.startsWith("--") &&
      (arg.startsWith("-e") || arg.startsWith("-p") || arg.startsWith("-r"))
    ) {
      return arg;
    }

    if (arg.startsWith("--")) {
      const eqIndex = arg.indexOf("=");
      const normalizedFlag = (eqIndex === -1 ? arg : arg.slice(0, eqIndex)).replace(/_/g, "-");
      for (const flag of BLOCKED_NODE_LONG_FLAGS) {
        if (normalizedFlag === flag) {
          return arg;
        }
      }
    }
  }

  return null;
}

/**
 * Localiza o script JS oficial de npm/npx para execução direta via Node sem cmd.exe.
 */
export function resolvePackageManagerCli(tool: "npm" | "npx"): string | null {
  const candidates: string[] = [
    path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", `${tool}-cli.js`),
  ];

  if (process.env.APPDATA) {
    candidates.push(
      path.join(process.env.APPDATA, "npm", "node_modules", "npm", "bin", `${tool}-cli.js`)
    );
  }

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  return null;
}

/**
 * Runner seguro para execução de comandos de console no workspace.
 * Aplica whitelist estrita de executáveis e sandbox de diretórios autorizados.
 */
export class TerminalRunner {
  private allowedPaths: string[];
  private allowedCommands: Set<string>;
  private defaultTimeoutMs: number;
  private projectRoot: string;

  constructor(options?: {
    allowedPaths?: string[];
    allowedCommands?: string[];
    timeoutMs?: number;
    projectRoot?: string;
  }) {
    this.allowedPaths = options?.allowedPaths || config.filesystem.allowedPaths;
    const rawAllowedCommands =
      options?.allowedCommands || config.orchestration.allowedCommands;
    this.allowedCommands = new Set(
      rawAllowedCommands.map((c) => c.toLowerCase().trim()).filter(Boolean)
    );
    this.defaultTimeoutMs =
      options?.timeoutMs || config.orchestration.timeoutMs;
    this.projectRoot = options?.projectRoot || process.cwd();
  }

  /**
   * Extrai o nome canônico do executável (sem extensão e em minúsculas).
   */
  getCanonicalCommand(command: string): string {
    const base = path.basename(command.trim());
    return base.replace(/\.(exe|cmd|bat)$/i, "").toLowerCase();
  }

  /**
   * Verifica se o comando informado pertence à whitelist permitida.
   */
  isCommandAllowed(command: string): boolean {
    const canonical = this.getCanonicalCommand(command);
    return this.allowedCommands.has(canonical);
  }

  /**
   * Executa um comando no workspace com validações de sandbox, whitelist e timeout.
   */
  async execute(options: TerminalExecutionOptions): Promise<TerminalExecutionResult> {
    const startTime = Date.now();
    const rawCommand = options.command.trim();
    const args = options.args || [];
    const targetCwd = options.cwd ? path.resolve(options.cwd) : this.projectRoot;
    const timeout = options.timeoutMs || this.defaultTimeoutMs;

    const fail = (error: string): TerminalExecutionResult => ({
      success: false,
      command: rawCommand,
      args,
      cwd: targetCwd,
      exitCode: null,
      stdout: "",
      stderr: "",
      durationMs: Date.now() - startTime,
      error,
    });

    const pathValidation = validateAllowedPath(targetCwd, this.allowedPaths);
    if (!pathValidation.allowed) {
      return fail(pathValidation.error || "Diretório de trabalho não autorizado.");
    }

    if (!this.isCommandAllowed(rawCommand)) {
      const allowedList = Array.from(this.allowedCommands).join(", ");
      return fail(
        `Comando '${rawCommand}' não permitido pela política de segurança. Comandos autorizados: [${allowedList}]`
      );
    }

    const isWindows = process.platform === "win32";
    const canonicalCmd = this.getCanonicalCommand(rawCommand);

    const unsafeArg = findUnsafeShellArg(args, canonicalCmd, isWindows);
    if (unsafeArg !== null) {
      return fail(
        `Argumento bloqueado pela política de segurança por conter metacaractere de shell não permitido: '${unsafeArg}'`
      );
    }

    if (canonicalCmd === "node") {
      const blockedFlag = findBlockedNodeFlag(args);
      if (blockedFlag !== null) {
        return fail(
          `Flag '${blockedFlag}' bloqueada pela política de segurança para o executável 'node'.`
        );
      }
    }

    let binToRun = rawCommand;
    let finalArgs = args;

    if (isWindows && (canonicalCmd === "npm" || canonicalCmd === "npx")) {
      const cliScript = resolvePackageManagerCli(canonicalCmd);
      if (!cliScript) {
        return fail(
          `Não foi possível localizar '${canonicalCmd}-cli.js' para execução direta via Node.js sem shell.`
        );
      }
      binToRun = process.execPath;
      finalArgs = [cliScript, ...args];
    } else if (canonicalCmd === "agy" && config.orchestration.agyBinPath) {
      binToRun = config.orchestration.agyBinPath;
    }

    const maxBuffer = 10 * 1024 * 1024;
    const abortController = new AbortController();
    const timeoutTimer = setTimeout(() => {
      abortController.abort();
    }, timeout);

    const childEnv = sanitizeChildEnv({
      ...process.env,
      ...(options.env || {}),
    });

    try {
      const { stdout, stderr } = await execFileAsync(binToRun, finalArgs, {
        cwd: targetCwd,
        windowsHide: true,
        maxBuffer,
        signal: abortController.signal,
        env: childEnv,
      });

      clearTimeout(timeoutTimer);

      return {
        success: true,
        command: rawCommand,
        args,
        cwd: targetCwd,
        exitCode: 0,
        stdout: (stdout || "").trim(),
        stderr: (stderr || "").trim(),
        durationMs: Date.now() - startTime,
      };
    } catch (err: any) {
      clearTimeout(timeoutTimer);

      const isAborted = abortController.signal.aborted || err?.name === "AbortError";
      const exitCode = typeof err?.code === "number" ? err.code : null;
      const stdout = (err?.stdout || "").trim();
      const stderr = (err?.stderr || "").trim();

      let errorMessage = err?.message || String(err);
      if (isAborted) {
        errorMessage = `Execução cancelada por tempo limite (timeout de ${timeout}ms excedido).`;
      }

      return {
        success: false,
        command: rawCommand,
        args,
        cwd: targetCwd,
        exitCode,
        stdout,
        stderr,
        durationMs: Date.now() - startTime,
        error: errorMessage,
      };
    }
  }
}