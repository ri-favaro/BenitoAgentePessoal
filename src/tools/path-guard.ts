import fs from "node:fs";
import path from "node:path";

const MAX_SYMLINK_DEPTH = 32;

function normalizeForCompare(p: string): string {
  return process.platform === "win32" ? p.toLowerCase() : p;
}

function isMissingPathError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function stripWindowsLongPrefix(p: string): string {
  if (process.platform === "win32" && p.startsWith("\\\\?\\")) {
    if (p.startsWith("\\\\?\\UNC\\")) {
      return "\\\\" + p.slice(8);
    }
    return p.slice(4);
  }
  return p;
}

function resolveWithSymlinkFallback(
  inputPath: string,
  visitedSymlinks: Set<string>
): { ok: true; path: string } | { ok: false; error: string } {
  let current = inputPath;
  const tailSegments: string[] = [];

  for (let steps = 0; steps < 256; steps++) {
    try {
      const realBase = stripWindowsLongPrefix(fs.realpathSync.native(current));
      return { ok: true, path: path.join(realBase, ...tailSegments.reverse()) };
    } catch (err) {
      if (!isMissingPathError(err)) {
        return {
          ok: false,
          error: `Falha ao resolver caminho canônico '${current}': ${(err as Error)?.message || String(err)}`,
        };
      }
    }

    try {
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink()) {
        const key = normalizeForCompare(current);
        if (visitedSymlinks.has(key) || visitedSymlinks.size >= MAX_SYMLINK_DEPTH) {
          return {
            ok: false,
            error: `Loop ou profundidade excessiva de links simbólicos detectado em '${current}'.`,
          };
        }
        visitedSymlinks.add(key);
        const linkTarget = stripWindowsLongPrefix(fs.readlinkSync(current));
        current = path.resolve(path.dirname(current), linkTarget);
        continue;
      }
    } catch (err) {
      if (!isMissingPathError(err)) {
        return {
          ok: false,
          error: `Falha ao inspecionar caminho '${current}': ${(err as Error)?.message || String(err)}`,
        };
      }
    }

    const parent = path.dirname(current);
    if (parent === current) {
      return { ok: true, path: path.join(current, ...tailSegments.reverse()) };
    }

    tailSegments.push(path.basename(current));
    current = parent;
  }

  return {
    ok: false,
    error: `Limite de resolução de caminho excedido para '${inputPath}'.`,
  };
}

/**
 * Resolve o caminho canônico real no sistema operacional (symlinks e junction points NTFS).
 * Para arquivos/pastas que ainda não existem, resolve o ancestral existente mais próximo
 * e recompõe os segmentos pendentes, seguindo também symlinks/junctions quebrados (dangling).
 */
export function resolveCanonicalPath(
  targetPath: string
): { ok: true; path: string } | { ok: false; error: string } {
  if (!targetPath || typeof targetPath !== "string" || targetPath.includes("\0")) {
    return { ok: false, error: "Caminho inválido ou contendo caractere nulo." };
  }

  try {
    return { ok: true, path: stripWindowsLongPrefix(fs.realpathSync.native(targetPath)) };
  } catch (err) {
    if (!isMissingPathError(err)) {
      return {
        ok: false,
        error: `Falha ao resolver caminho canônico '${targetPath}': ${(err as Error)?.message || String(err)}`,
      };
    }
  }

  const visitedSymlinks = new Set<string>();
  const rawSegments = targetPath.split(/[\\/]+/);

  if (!rawSegments.includes("..")) {
    return resolveWithSymlinkFallback(path.resolve(targetPath), visitedSymlinks);
  }

  const absInput = path.isAbsolute(targetPath)
    ? targetPath
    : `${process.cwd()}${path.sep}${targetPath}`;
  const parsedRoot = path.parse(absInput).root;
  const parts = absInput.slice(parsedRoot.length).split(/[\\/]+/).filter(Boolean);

  let walk = parsedRoot;
  for (const part of parts) {
    if (part === ".") continue;
    if (part === "..") {
      const resolvedWalk = resolveWithSymlinkFallback(walk, visitedSymlinks);
      if (!resolvedWalk.ok) {
        return resolvedWalk;
      }
      walk = path.dirname(resolvedWalk.path);
    } else {
      walk = `${walk.endsWith(path.sep) ? walk : walk + path.sep}${part}`;
    }
  }

  return resolveWithSymlinkFallback(walk, visitedSymlinks);
}

/**
 * Verifica se um caminho de destino (targetPath) está estritamente contido dentro
 * de um diretório pai (parentDir), tratando especificidades do Windows (case-insensitivity,
 * barras invertidas/normais e letras de unidade de disco).
 */
export function isPathInside(parentDir: string, targetPath: string): boolean {
  const resolvedParent = path.resolve(parentDir);
  const resolvedTarget = path.resolve(targetPath);

  const normParent = normalizeForCompare(resolvedParent);
  const normTarget = normalizeForCompare(resolvedTarget);

  const rel = path.relative(normParent, normTarget);

  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export interface PathValidationResult {
  allowed: boolean;
  resolvedPath: string;
  error?: string;
}

/**
 * Valida se o targetPath pertence a pelo menos um dos diretórios autorizados,
 * exigindo conformidade tanto léxica quanto canônica real (anti-symlink/junction escape).
 */
export function validateAllowedPath(
  targetPath: string,
  allowedDirs: string[]
): PathValidationResult {
  if (!targetPath || typeof targetPath !== "string" || targetPath.includes("\0")) {
    return {
      allowed: false,
      resolvedPath: "",
      error: "Caminho inválido ou não fornecido.",
    };
  }

  const lexicalPath = path.resolve(targetPath);
  const lexicalAllowedDirs = allowedDirs.map((dir) => path.resolve(dir));

  const isLexicallyAllowed = lexicalAllowedDirs.some((dir) =>
    isPathInside(dir, lexicalPath)
  );

  if (!isLexicallyAllowed) {
    return {
      allowed: false,
      resolvedPath: lexicalPath,
      error: `Acesso negado: o caminho '${lexicalPath}' está fora dos diretórios autorizados. Pastas permitidas: [${lexicalAllowedDirs.join(", ")}]`,
    };
  }

  const canonicalTarget = resolveCanonicalPath(targetPath);
  if (!canonicalTarget.ok) {
    return {
      allowed: false,
      resolvedPath: lexicalPath,
      error: `Acesso negado: ${canonicalTarget.error}`,
    };
  }

  const realAllowedDirs: string[] = [];
  for (const dir of lexicalAllowedDirs) {
    const resolvedDir = resolveCanonicalPath(dir);
    if (resolvedDir.ok) {
      realAllowedDirs.push(resolvedDir.path);
    }
  }

  const isCanonicallyAllowed = realAllowedDirs.some((dir) =>
    isPathInside(dir, canonicalTarget.path)
  );

  if (!isCanonicallyAllowed) {
    return {
      allowed: false,
      resolvedPath: canonicalTarget.path,
      error: `Acesso negado: o caminho real '${canonicalTarget.path}' (referenciado por '${lexicalPath}') está fora dos diretórios autorizados. Pastas permitidas: [${lexicalAllowedDirs.join(", ")}]`,
    };
  }

  return {
    allowed: true,
    resolvedPath: canonicalTarget.path,
  };
}