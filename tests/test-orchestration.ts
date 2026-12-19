import fs from "node:fs";
import path from "node:path";
import assert from "node:assert";
import pc from "picocolors";
import {
  TerminalRunner,
  findBlockedNodeFlag,
  findUnsafeShellArg,
  sanitizeChildEnv,
} from "../src/orchestration/terminal-runner.js";
import { TaskPacker } from "../src/orchestration/task-packer.js";
import { CodingOrchestrator } from "../src/orchestration/coding-orchestrator.js";
import { createOrchestrationTools } from "../src/tools/orchestration-tools.js";
import { GitHubService, type GitHubIssueDetail } from "../src/core/github-service.js";
import { config } from "../src/config.js";

async function runOrchestrationTests() {
  console.log(pc.cyan("\n=== TESTES DO SISTEMA DE ORQUESTRAÇÃO & CODING RUNNER (ISSUE #21 / #53) ===\n"));

  const projectRoot = process.cwd();
  const allowedPaths = [projectRoot];
  const tmpDir = fs.mkdtempSync(path.join(projectRoot, ".tmp-test-orch-"));

  try {
    const okScript = path.join(tmpDir, "ok.mjs");
    fs.writeFileSync(okScript, "console.log('ORCHESTRATION_RUNNER_OK');\n", "utf8");

    const sleepScript = path.join(tmpDir, "sleep.mjs");
    fs.writeFileSync(sleepScript, "setTimeout(() => console.log('concluido'), 1000);\n", "utf8");

    const echoArgsScript = path.join(tmpDir, "echo-args.mjs");
    fs.writeFileSync(echoArgsScript, "console.log(JSON.stringify(process.argv.slice(2)));\n", "utf8");

    const envCheckScript = path.join(tmpDir, "env-check.mjs");
    fs.writeFileSync(
      envCheckScript,
      [
        "const keys = [",
        "  'TEST_ORCH_BOT_TOKEN',",
        "  'TEST_ORCH_API_KEY',",
        "  'TEST_ORCH_WEBHOOK_SECRET',",
        "  'TEST_ORCH_DB_PASSWORD',",
        "  'TOKEN',",
        "  'TEST_ORCH_OVERRIDE_TOKEN',",
        "  'NODE_OPTIONS',",
        "  'TEST_ORCH_SAFE_VAR',",
        "];",
        "const out = {};",
        "for (const k of keys) out[k] = process.env[k] ?? null;",
        "console.log(JSON.stringify(out));",
      ].join("\n"),
      "utf8"
    );

    // ==========================================
    // 1. TESTES DO TERMINAL RUNNER
    // ==========================================
    console.log(pc.yellow("1. Testando TerminalRunner (Sandbox, Whitelist & Hardening)..."));

    const runner = new TerminalRunner({
      projectRoot,
      allowedPaths,
      allowedCommands: ["agy", "npm", "npx", "git", "node", "gh"],
      timeoutMs: 15000,
    });

    assert.ok(
      config.orchestration.allowedCommands.includes("gh"),
      "A configuração padrão de comandos permitidos deve incluir 'gh'"
    );

    // 1.1 Bloqueio de diretório fora da sandbox
    const forbiddenDir = path.resolve("C:\\Windows\\System32");
    const sandboxBlockRes = await runner.execute({
      command: "node",
      args: ["-v"],
      cwd: forbiddenDir,
    });

    assert.ok(
      !sandboxBlockRes.success && sandboxBlockRes.error?.includes("Acesso negado"),
      `Falha na trava de sandbox do TerminalRunner: ${JSON.stringify(sandboxBlockRes)}`
    );
    console.log(pc.green("✔ Sandbox bloqueou execução fora dos diretórios autorizados!"));

    // 1.2 Bloqueio de comando fora da whitelist
    const forbiddenCmdRes = await runner.execute({
      command: "curl",
      args: ["https://example.com"],
    });

    assert.ok(
      !forbiddenCmdRes.success && forbiddenCmdRes.error?.includes("não permitido pela política de segurança"),
      `Falha na whitelist do TerminalRunner: ${JSON.stringify(forbiddenCmdRes)}`
    );
    console.log(pc.green("✔ Whitelist bloqueou comando não autorizado (curl)!"));

    // 1.3 Execução com sucesso de comando permitido (script .mjs)
    const validExecRes = await runner.execute({
      command: "node",
      args: [okScript],
    });

    assert.ok(
      validExecRes.success && validExecRes.stdout.includes("ORCHESTRATION_RUNNER_OK"),
      `Falha na execução de comando permitido: ${JSON.stringify(validExecRes)}`
    );
    console.log(pc.green(`✔ Comando permitido executou com sucesso em ${validExecRes.durationMs}ms!`));

    // 1.4 Teste de timeout do runner
    const timeoutRunner = new TerminalRunner({
      projectRoot,
      allowedPaths,
      allowedCommands: ["node"],
      timeoutMs: 150,
    });

    const timeoutRes = await timeoutRunner.execute({
      command: "node",
      args: [sleepScript],
    });

    assert.ok(
      !timeoutRes.success && timeoutRes.error?.includes("tempo limite"),
      `Falha no controle de timeout do TerminalRunner: ${JSON.stringify(timeoutRes)}`
    );
    console.log(pc.green("✔ Trava de timeout abortou processo longo com sucesso!"));

    // 1.5 Bloqueio de metacaracteres de shell
    const metaPayloads: Array<{ command: string; args: string[] }> = [
      { command: "npm", args: ["test", "&", "whoami"] },
      { command: "npx", args: ["tsc", "|", "more"] },
      { command: "git", args: ["status", ";", "id"] },
      { command: "npm", args: ["run", "`calc`"] },
      { command: "npm", args: ["run", "^test"] },
      { command: "npm", args: ["run", "%COMSPEC%"] },
      { command: "git", args: ["log", ">", "out.txt"] },
      { command: "git", args: ["log", "<", "in.txt"] },
    ];

    for (const payload of metaPayloads) {
      const blocked = await runner.execute(payload);
      assert.ok(
        !blocked.success && blocked.error?.includes("metacaractere de shell"),
        `Metacaractere não bloqueado para ${payload.command} ${JSON.stringify(payload.args)}: ${JSON.stringify(blocked)}`
      );
    }

    assert.strictEqual(
      findUnsafeShellArg(["--prompt", "## Issue | tabela > output & ok `code`; %env% ^1 <tag>"], "agy", true),
      null,
      "Prompt Markdown interno do agy deve ser permitido"
    );
    assert.strictEqual(
      findUnsafeShellArg(["--prompt", "ok", "&", "whoami"], "agy", true),
      "&",
      "Argumentos fora do valor de --prompt no agy devem ser bloqueados"
    );
    assert.strictEqual(
      findUnsafeShellArg(["--prompt", "--prompt", "&"], "agy", true),
      "&",
      "Segundo '--prompt' consumido como valor não deve liberar o argumento seguinte"
    );
    console.log(pc.green("✔ Bloqueio de metacaracteres de shell validado (com exceção estrita para --prompt do agy)!"));

    // 1.6 Execução direta de npm e npx sem cmd.exe
    const npmVerRes = await runner.execute({ command: "npm", args: ["--version"] });
    assert.ok(
      npmVerRes.success && /^\d+\.\d+\.\d+/.test(npmVerRes.stdout),
      `Falha ao executar npm --version diretamente: ${JSON.stringify(npmVerRes)}`
    );
    const npxVerRes = await runner.execute({ command: "npx", args: ["--version"] });
    assert.ok(
      npxVerRes.success && /^\d+\.\d+\.\d+/.test(npxVerRes.stdout),
      `Falha ao executar npx --version diretamente: ${JSON.stringify(npxVerRes)}`
    );
    console.log(pc.green(`✔ npm (${npmVerRes.stdout}) e npx (${npxVerRes.stdout}) executados diretamente sem cmd.exe!`));

    // 1.7 Bloqueio de flags de avaliação/injeção no Node.js
    const blockedNodeCases: string[][] = [
      ["-e", "console.log(1)"],
      ["-econsole.log(1)"],
      ["--eval", "console.log(1)"],
      ["--eval=console.log(1)"],
      ["-p", "1+1"],
      ["-pe", "1+1"],
      ["--print", "1+1"],
      ["-r", "./hook.js"],
      ["--require", "./hook.js"],
      ["--require=./hook.js"],
      ["--import", "./hook.mjs"],
      ["--loader", "./loader.mjs"],
      ["--experimental-loader", "./loader.mjs"],
      ["--input-type=module"],
      ["--inspect"],
      ["--experimental_loader=./loader.mjs"],
      ["--experimental_loader=data:text/javascript,console.log(1)"],
      ["--input_type=module"],
      ["--inspect-brk"],
      ["--inspect_brk"],
      ["--inspect_port=9229"],
      ["--inspect-wait"],
      ["--inspect_wait"],
      ["--inspect=9229"],
    ];

    for (const badArgs of blockedNodeCases) {
      const flagRes = await runner.execute({ command: "node", args: badArgs });
      assert.ok(
        !flagRes.success && flagRes.error?.includes("bloqueada pela política de segurança"),
        `Flag perigosa não bloqueada no node (${JSON.stringify(badArgs)}): ${JSON.stringify(flagRes)}`
      );
    }

    assert.strictEqual(
      findBlockedNodeFlag([echoArgsScript, "--", "-e", "literal"]),
      null,
      "Argumentos após '--' pertencem ao script e não devem ser bloqueados como flags do node"
    );
    const passthroughRes = await runner.execute({
      command: "node",
      args: [echoArgsScript, "--", "-e", "literal"],
    });
    assert.ok(
      passthroughRes.success && passthroughRes.stdout.includes('"-e"'),
      `Falha em execução legítima com '--': ${JSON.stringify(passthroughRes)}`
    );
    console.log(pc.green("✔ Flags perigosas do node bloqueadas com sucesso (e '--' preservado)!"));

    // 1.8 Isolamento de variáveis de ambiente sensíveis
    const prevEnv = {
      TEST_ORCH_BOT_TOKEN: process.env.TEST_ORCH_BOT_TOKEN,
      TEST_ORCH_API_KEY: process.env.TEST_ORCH_API_KEY,
      TEST_ORCH_WEBHOOK_SECRET: process.env.TEST_ORCH_WEBHOOK_SECRET,
      TEST_ORCH_DB_PASSWORD: process.env.TEST_ORCH_DB_PASSWORD,
      TOKEN: process.env.TOKEN,
      TEST_ORCH_SAFE_VAR: process.env.TEST_ORCH_SAFE_VAR,
    };

    try {
      process.env.TEST_ORCH_BOT_TOKEN = "secret-bot-token";
      process.env.TEST_ORCH_API_KEY = "secret-api-key";
      process.env.TEST_ORCH_WEBHOOK_SECRET = "secret-webhook";
      process.env.TEST_ORCH_DB_PASSWORD = "secret-password";
      process.env.TOKEN = "secret-bare-token";
      process.env.TEST_ORCH_SAFE_VAR = "valor-seguro";

      const envRes = await runner.execute({
        command: "node",
        args: [envCheckScript],
        env: {
          TEST_ORCH_OVERRIDE_TOKEN: "secret-override-token",
          NODE_OPTIONS: "--require=./evil.js",
        },
      });

      assert.ok(envRes.success, `Falha no teste de isolamento de env: ${JSON.stringify(envRes)}`);
      const observed = JSON.parse(envRes.stdout);
      assert.strictEqual(observed.TEST_ORCH_BOT_TOKEN, null);
      assert.strictEqual(observed.TEST_ORCH_API_KEY, null);
      assert.strictEqual(observed.TEST_ORCH_WEBHOOK_SECRET, null);
      assert.strictEqual(observed.TEST_ORCH_DB_PASSWORD, null);
      assert.strictEqual(observed.TOKEN, null);
      assert.strictEqual(observed.TEST_ORCH_OVERRIDE_TOKEN, null);
      assert.strictEqual(observed.NODE_OPTIONS, null);
      assert.strictEqual(observed.TEST_ORCH_SAFE_VAR, "valor-seguro");

      const sanitized = sanitizeChildEnv({
        PATH: "C:\\Windows",
        GEMINI_API_KEY: "abc",
        TELEGRAM_BOT_TOKEN: "def",
        MY_SECRET: "ghi",
        DB_PASSWORD: "jkl",
        NODE_OPTIONS: "--require=./evil.js",
        SAFE_FLAG: "1",
      });
      assert.deepStrictEqual(sanitized, { PATH: "C:\\Windows", SAFE_FLAG: "1" });
      console.log(pc.green("✔ Variáveis sensíveis filtradas do processo filho com sucesso!"));
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }

    // ==========================================
    // 2. TESTES DO TASK PACKER
    // ==========================================
    console.log(pc.yellow("\n2. Testando TaskPacker (Estruturação de Contexto & Regras)..."));

    const taskPacker = new TaskPacker();
    const mockIssue: GitHubIssueDetail = {
      number: 21,
      title: "feat(orchestration): terminal runner para acionar coding LLMs",
      body: "## Objetivo\nImplementar terminal runner seguro para delegar issues ao AGY CLI.\n\n## Critérios de Aceite\n- [ ] Sandbox path-guard\n- [ ] Whitelist",
      state: "open",
      labels: ["enhancement"],
      url: "https://github.com/ri-favaro/BenitoAgentePessoal/issues/21",
    };

    const packed = taskPacker.packTask({
      issue: mockIssue,
      codeSnippets: [
        {
          path: "src/tools/path-guard.ts",
          content: "export function validateAllowedPath(path, dirs) { ... }",
        },
      ],
      additionalInstructions: "Não utilize frameworks externos de IA.",
    });

    assert.ok(
      packed.issueNumber === 21 &&
        packed.branchName.startsWith("feat/issue-21") &&
        packed.prompt.includes("TAREFA DE IMPLEMENTAÇÃO: Issue #21") &&
        packed.prompt.includes("DIRETRIZES DE ENGENHARIA") &&
        packed.prompt.includes("src/tools/path-guard.ts") &&
        packed.prompt.includes("Não utilize frameworks externos de IA.") &&
        packed.prompt.includes("Passos Obrigatórios para Conclusão") &&
        packed.prompt.includes("git push -u origin") &&
        packed.contextSnippetsCount === 1,
      `Falha na montagem de prompt do TaskPacker: ${JSON.stringify(packed)}`
    );
    console.log(pc.green("✔ TaskPacker empacotou contexto, regras, código e instruções de git push com alta fidelidade!"));

    // ==========================================
    // 3. TESTES DO CODING ORCHESTRATOR
    // ==========================================
    console.log(pc.yellow("\n3. Testando CodingOrchestrator (Dry-Run & Validações)..."));

    class MockGitHubService extends GitHubService {
      override async getIssue(num: number): Promise<any> {
        return {
          success: true,
          issue: {
            number: num,
            title: "Implementar funcionalidade de teste",
            body: "Descrição detalhada do teste unitário.",
            state: "open",
            labels: ["test"],
            url: `https://github.com/teste/issues/${num}`,
          },
        };
      }
    }

    const orchestrator = new CodingOrchestrator({
      projectRoot,
      terminalRunner: runner,
      taskPacker,
      gitHubService: new MockGitHubService(projectRoot),
    });

    const prepRes = await orchestrator.prepareTask({ issueNumber: 21 });
    assert.ok(
      prepRes.success && prepRes.packedTask?.issueNumber === 21,
      `Falha no prepareTask do orchestrator: ${JSON.stringify(prepRes)}`
    );
    console.log(pc.green("✔ prepareTask consultou issue e empacotou com sucesso!"));

    const dryRunRes = await orchestrator.delegateIssue({
      issueNumber: 21,
      dryRun: true,
    });
    assert.ok(
      dryRunRes.success && dryRunRes.terminalResult?.stdout.includes("[DRY-RUN]"),
      `Falha na execução dry-run do orchestrator: ${JSON.stringify(dryRunRes)}`
    );
    console.log(pc.green("✔ delegateIssue executou simulação em dry-run perfeitamente!"));

    const dryRunPrRes = await orchestrator.delegateIssue({
      issueNumber: 21,
      dryRun: true,
      autoCreatePr: true,
    });
    assert.ok(
      dryRunPrRes.success &&
        dryRunPrRes.pullRequest?.prNumber === 999 &&
        dryRunPrRes.pullRequest?.url?.includes("[DRY-RUN]"),
      `Falha na simulação de PR em delegateIssue: ${JSON.stringify(dryRunPrRes)}`
    );
    console.log(pc.green("✔ delegateIssue com autoCreatePr simulou abertura de PR em dry-run!"));

    // ==========================================
    // 4. TESTES DAS FERRAMENTAS (ORCHESTRATION TOOLS)
    // ==========================================
    console.log(pc.yellow("\n4. Testando Ferramentas de Orquestração (createOrchestrationTools)..."));

    const tools = createOrchestrationTools({
      terminalRunner: runner,
      codingOrchestrator: orchestrator,
    });

    const toolExecRes: any = await tools.execute_workspace_command.execute({
      command: "git",
      args: ["--version"],
    });
    assert.ok(
      toolExecRes.success && toolExecRes.stdout.includes("git version"),
      `Falha em execute_workspace_command: ${JSON.stringify(toolExecRes)}`
    );
    console.log(pc.green("✔ Ferramenta execute_workspace_command executou comando permitido com sucesso!"));

    const hitlBlockedRes: any = await tools.delegate_issue_to_coding_agent.execute({
      issueNumber: 21,
      confirmedByUser: false,
      dryRun: false,
    });
    assert.ok(
      !hitlBlockedRes.success && hitlBlockedRes.error?.includes("Human-in-the-Loop"),
      `Falha na trava Human-in-the-Loop: ${JSON.stringify(hitlBlockedRes)}`
    );
    console.log(pc.green("✔ Trava Human-in-the-Loop bloqueou execução sem consentimento do usuário!"));

    const toolDryRunRes: any = await tools.delegate_issue_to_coding_agent.execute({
      issueNumber: 21,
      confirmedByUser: false,
      dryRun: true,
    });
    assert.ok(
      toolDryRunRes.success && toolDryRunRes.dryRun === true,
      `Falha no dry-run da ferramenta: ${JSON.stringify(toolDryRunRes)}`
    );
    console.log(pc.green("✔ Ferramenta delegate_issue_to_coding_agent concluiu dry-run com segurança!"));

    const toolPrepRes: any = await tools.prepare_coding_task.execute({
      issueNumber: 21,
      additionalInstructions: "Priorize modularidade e clareza.",
    });
    assert.ok(
      toolPrepRes.success && toolPrepRes.fullPrompt.includes("Priorize modularidade e clareza."),
      `Falha em prepare_coding_task: ${JSON.stringify(toolPrepRes)}`
    );
    console.log(pc.green("✔ Ferramenta prepare_coding_task retornou dados estruturados com sucesso!"));

    const toolDryRunPrRes: any = await tools.delegate_issue_to_coding_agent.execute({
      issueNumber: 21,
      confirmedByUser: false,
      dryRun: true,
      autoCreatePr: true,
    });
    assert.ok(
      toolDryRunPrRes.success && toolDryRunPrRes.pullRequest?.prNumber === 999,
      `Falha em delegate_issue_to_coding_agent com autoCreatePr: ${JSON.stringify(toolDryRunPrRes)}`
    );
    console.log(pc.green("✔ Ferramenta delegate_issue_to_coding_agent com autoCreatePr retornou PR com sucesso!"));

    console.log(pc.green("\nTodos os testes de Orquestração Técnica & Hardening (Issues #21/#53) passaram com 100% de sucesso!\n"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runOrchestrationTests().catch((err) => {
  console.error(pc.red("Erro fatal no teste de Orquestração:"), err);
  process.exit(1);
});