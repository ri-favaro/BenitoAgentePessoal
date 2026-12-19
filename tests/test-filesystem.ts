import path from "node:path";
import os from "node:os";
import fs from "node:fs/promises";
import {
  isPathInside,
  resolveCanonicalPath,
  validateAllowedPath,
} from "../src/tools/path-guard.js";
import { createFilesystemTools } from "../src/tools/filesystem-tools.js";

function assert(condition: boolean, message: string) {
  if (!condition) {
    console.error(`❌ Falha: ${message}`);
    process.exit(1);
  }
}

async function runTests() {
  console.log("🧪 Iniciando testes de segurança do sistema de arquivos (Path Guard)...\n");

  const projectDir = process.cwd();
  const obsidianDir = "G:\\CofreObsidian\\AgentePessoal";
  const allowedDirs = [projectDir, obsidianDir];

  // 1. Testes unitários de isPathInside
  console.log("1. Testando isPathInside...");

  assert(
    isPathInside(projectDir, path.join(projectDir, "src", "tools", "index.ts")),
    "Arquivo interno do projeto deve ser permitido"
  );
  assert(
    isPathInside(obsidianDir, "G:\\CofreObsidian\\AgentePessoal\\Notas\\ideia.md"),
    "Arquivo dentro do cofre do Obsidian deve ser permitido"
  );
  assert(
    isPathInside(projectDir, projectDir),
    "O próprio diretório pai deve ser considerado contido nele mesmo"
  );
  assert(
    !isPathInside(projectDir, path.join(projectDir, "..", "outro-projeto", "segredo.env")),
    "Tentativa de path traversal com '..' para fora do projeto deve ser bloqueada"
  );
  assert(
    !isPathInside(obsidianDir, "G:\\CofreObsidian\\OutroCofrePrivado\\nota.md"),
    "Pasta irmã fora de AgentePessoal deve ser bloqueada"
  );
  assert(
    !isPathInside(obsidianDir, "G:\\CofreObsidian\\AgentePessoalFake\\nota.md"),
    "Pasta com prefixo similar deve ser bloqueada"
  );
  assert(
    !isPathInside("G:\\Projetos", "C:\\Windows\\System32\\calc.exe"),
    "Arquivo em outra unidade de disco (C: vs G:) deve ser bloqueado"
  );
  assert(
    isPathInside("g:\\cofreobsidian\\agentepessoal", "G:\\COFREOBSIDIAN\\AgentePessoal\\nota.md"),
    "Diferenças de maiúsculas/minúsculas no Windows devem ser tratadas corretamente"
  );

  console.log("✔ Testes de isPathInside passaram com sucesso.\n");

  // 2. Testes de validateAllowedPath
  console.log("2. Testando validateAllowedPath...");

  const validRes = validateAllowedPath("src/config.ts", allowedDirs);
  assert(validRes.allowed === true, "Caminho relativo dentro do projeto deve ser permitido");
  assert(
    validRes.resolvedPath === path.resolve("src/config.ts"),
    "Deve retornar o caminho absoluto resolvido"
  );

  const invalidRes = validateAllowedPath("C:\\Windows\\System32\\cmd.exe", allowedDirs);
  assert(invalidRes.allowed === false, "Caminho fora das pastas autorizadas deve ser negado");
  assert(
    typeof invalidRes.error === "string" && invalidRes.error.includes("Acesso negado"),
    "Deve conter mensagem de erro clara informando 'Acesso negado'"
  );

  const nullByteRes = validateAllowedPath(path.join(projectDir, "src\0.ts"), allowedDirs);
  assert(nullByteRes.allowed === false, "Caminho contendo byte nulo deve ser bloqueado");

  console.log("✔ Testes de validateAllowedPath passaram com sucesso.\n");

  // 3. Testes de integração com as ferramentas (createFilesystemTools)
  console.log("3. Testando ferramentas de sistema de arquivos...");
  const fsTools = createFilesystemTools(allowedDirs);

  const tempTestFile = path.join(projectDir, "tests", "temp_sandbox_test.txt");
  const testContent = "Teste de escrita em diretório autorizado pelo Benito!";

  try {
    const writeResult: any = await (fsTools.write_file as any).execute({
      filePath: tempTestFile,
      content: testContent,
    });
    assert(writeResult.success === true, "write_file em local permitido deve ter sucesso");

    const readResult: any = await (fsTools.read_file as any).execute({
      filePath: tempTestFile,
    });
    assert(readResult.success === true, "read_file em local permitido deve ter sucesso");
    assert(readResult.content === testContent, "Conteúdo lido deve ser idêntico ao escrito");

    const listResult: any = await (fsTools.list_directory as any).execute({
      dirPath: path.join(projectDir, "tests"),
    });
    assert(listResult.success === true, "list_directory em pasta permitida deve ter sucesso");
    assert(
      listResult.items.some((item: any) => item.name === "temp_sandbox_test.txt"),
      "list_directory deve listar o arquivo recém-criado"
    );
  } finally {
    try {
      await fs.unlink(tempTestFile);
    } catch {}
  }

  const blockedFile = "C:\\Windows\\Temp\\arquivo_malicioso_teste.txt";

  const blockedWrite: any = await (fsTools.write_file as any).execute({
    filePath: blockedFile,
    content: "Não deveria escrever aqui!",
  });
  assert(blockedWrite.success === false, "write_file em pasta não permitida DEVE falhar");
  assert(
    blockedWrite.error.includes("Acesso negado"),
    "write_file bloqueado deve retornar erro de acesso negado"
  );

  const blockedRead: any = await (fsTools.read_file as any).execute({
    filePath: "C:\\Windows\\System32\\drivers\\etc\\hosts",
  });
  assert(blockedRead.success === false, "read_file em pasta não permitida DEVE falhar");
  assert(
    blockedRead.error.includes("Acesso negado"),
    "read_file bloqueado deve retornar erro de acesso negado"
  );

  const blockedList: any = await (fsTools.list_directory as any).execute({
    dirPath: "C:\\Windows",
  });
  assert(blockedList.success === false, "list_directory em pasta não permitida DEVE falhar");
  assert(
    blockedList.error.includes("Acesso negado"),
    "list_directory bloqueado deve retornar erro de acesso negado"
  );

  console.log("✔ Testes de ferramentas com trava de segurança passaram com sucesso!\n");

  // 4. Testes de Symlinks / Junction Points NTFS (Issue #54)
  console.log("4. Testando proteção real contra escape via symlink / junction point...");
  const sandboxTempRoot = await fs.mkdtemp(path.join(projectDir, ".tmp-pathguard-test-"));
  const outsideTempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "benito-outside-test-"));
  const outsideSubDir = path.join(outsideTempRoot, "sub");
  const outsideSecret = path.join(outsideSubDir, "segredo.txt");
  const outsideEscapeJunction = path.join(sandboxTempRoot, "escape-junction");
  const internalTargetDir = path.join(sandboxTempRoot, "interno");
  const internalJunction = path.join(sandboxTempRoot, "internal-junction");
  const internalFile = path.join(internalTargetDir, "ok.txt");
  const danglingLink = path.join(sandboxTempRoot, "dangling-link");
  const scopedTools = createFilesystemTools([sandboxTempRoot]);

  try {
    await fs.mkdir(outsideSubDir, { recursive: true });
    await fs.writeFile(outsideSecret, "SEGREDO_FORA_DA_SANDBOX", "utf8");
    await fs.mkdir(internalTargetDir, { recursive: true });
    await fs.writeFile(internalFile, "CONTEUDO_INTERNO_OK", "utf8");

    const linkType = process.platform === "win32" ? "junction" : "dir";
    await fs.symlink(outsideSubDir, outsideEscapeJunction, linkType);
    await fs.symlink(internalTargetDir, internalJunction, linkType);

    // 4.1 Junction apontando para fora deve ser bloqueado (direto, existente, novo e '..' após junction)
    const juncDirect = validateAllowedPath(outsideEscapeJunction, [sandboxTempRoot]);
    assert(juncDirect.allowed === false, "Junction apontando para fora deve ser bloqueado");
    assert(
      typeof juncDirect.error === "string" && juncDirect.error.includes("Acesso negado"),
      "Bloqueio de junction deve retornar 'Acesso negado'"
    );

    const juncExisting = validateAllowedPath(
      path.join(outsideEscapeJunction, "segredo.txt"),
      [sandboxTempRoot]
    );
    assert(juncExisting.allowed === false, "Arquivo existente via junction externo deve ser bloqueado");

    const juncNewFile = validateAllowedPath(
      path.join(outsideEscapeJunction, "nova-subpasta", "novo.txt"),
      [sandboxTempRoot]
    );
    assert(juncNewFile.allowed === false, "Novo arquivo em pasta inexistente via junction externo deve ser bloqueado");

    const juncDotDotNewFile = validateAllowedPath(
      `${outsideEscapeJunction}${path.sep}..${path.sep}escape-via-dotdot.txt`,
      [sandboxTempRoot]
    );
    assert(
      juncDotDotNewFile.allowed === false,
      "Novo arquivo via '..' após junction externo deve ser bloqueado"
    );

    // 4.2 Tools devem negar leitura, escrita e listagem através do junction externo
    const juncRead: any = await (scopedTools.read_file as any).execute({
      filePath: path.join(outsideEscapeJunction, "segredo.txt"),
    });
    assert(juncRead.success === false && juncRead.error.includes("Acesso negado"), "read_file via junction externo deve falhar");

    const juncWrite: any = await (scopedTools.write_file as any).execute({
      filePath: path.join(outsideEscapeJunction, "nova-subpasta", "hack.txt"),
      content: "escape!",
    });
    assert(juncWrite.success === false && juncWrite.error.includes("Acesso negado"), "write_file via junction externo deve falhar");

    const juncList: any = await (scopedTools.list_directory as any).execute({
      dirPath: outsideEscapeJunction,
    });
    assert(juncList.success === false && juncList.error.includes("Acesso negado"), "list_directory via junction externo deve falhar");

    // 4.3 Junction apontando para dentro da sandbox deve continuar permitido
    const internalCheck = validateAllowedPath(
      path.join(internalJunction, "ok.txt"),
      [sandboxTempRoot]
    );
    assert(internalCheck.allowed === true, "Junction interno apontando para dentro da sandbox deve ser permitido");

    const internalRead: any = await (scopedTools.read_file as any).execute({
      filePath: path.join(internalJunction, "ok.txt"),
    });
    assert(
      internalRead.success === true && internalRead.content === "CONTEUDO_INTERNO_OK",
      "read_file via junction interno deve funcionar"
    );

    // 4.4 Escrita de novo arquivo em subdiretório novo dentro da sandbox deve ser permitida
    const safeNewFile = path.join(sandboxTempRoot, "nova-pasta-ok", "arquivo.txt");
    const safeNewCheck = validateAllowedPath(safeNewFile, [sandboxTempRoot]);
    assert(safeNewCheck.allowed === true, "Novo arquivo em pasta interna inexistente deve ser permitido");

    const canonicalSafe = resolveCanonicalPath(safeNewFile);
    assert(canonicalSafe.ok === true, "resolveCanonicalPath deve resolver novo arquivo interno");

    // 4.5 Caminho relativo contendo '..' após junction externo
    const prevCwd = process.cwd();
    try {
      process.chdir(sandboxTempRoot);
      const relEscape = validateAllowedPath(
        `escape-junction${path.sep}..${path.sep}vazou.txt`,
        [sandboxTempRoot]
      );
      assert(
        relEscape.allowed === false,
        "Caminho relativo 'escape-junction\\..\\vazou.txt' deve ser bloqueado"
      );
    } finally {
      process.chdir(prevCwd);
    }

    // 4.6 Junction/symlink quebrado (dangling) apontando para fora + '..' após dangling
    await fs.symlink(
      path.join(outsideTempRoot, "pasta-inexistente"),
      danglingLink,
      linkType
    );
    const danglingDirect = validateAllowedPath(danglingLink, [sandboxTempRoot]);
    assert(
      danglingDirect.allowed === false,
      "Junction/symlink quebrado (dangling) para fora deve ser bloqueado"
    );
    const danglingDotDot = validateAllowedPath(
      `${danglingLink}${path.sep}..${path.sep}vazou-dangling.txt`,
      [sandboxTempRoot]
    );
    assert(
      danglingDotDot.allowed === false,
      "Novo arquivo via '..' após junction/symlink quebrado externo deve ser bloqueado"
    );

    console.log("✔ Proteção real contra escape via symlink / junction point validada com sucesso!\n");
  } finally {
    for (const linkPath of [outsideEscapeJunction, internalJunction, danglingLink]) {
      try {
        await fs.unlink(linkPath);
      } catch {}
    }
    await fs.rm(sandboxTempRoot, { recursive: true, force: true });
    await fs.rm(outsideTempRoot, { recursive: true, force: true });
  }

  console.log("🎉 Todos os testes de segurança do sistema de arquivos passaram!");
}

runTests().catch((err) => {
  console.error("❌ Erro inesperado nos testes:", err);
  process.exit(1);
});