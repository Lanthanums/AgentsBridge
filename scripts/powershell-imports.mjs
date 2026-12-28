import { spawnSync } from "node:child_process";
import { lstatSync, readdirSync } from "node:fs";
import { isAbsolute, join, posix, relative, sep } from "node:path";
import { isJsonObject } from "../src/bridge/json-object.mjs";

// Use the same parser and file encoding as the Windows tools. Inspect the
// command structure only. Neither Join-Path nor the target script is run.
const inspect = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$files = ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
$references = foreach ($file in $files) {
  $tokens = $null
  $errors = $null
  $ast = [Management.Automation.Language.Parser]::ParseFile(
    [IO.Path]::GetFullPath($file), [ref]$tokens, [ref]$errors)
  if ($errors.Count) {
    throw ('PowerShell syntax error: ' + $file + ':' + $errors[0].Extent.StartLineNumber + ' ' + $errors[0].Message)
  }
  # Tests pass temporary paths and script blocks to their drivers.
  # Validate their syntax without treating those arguments as imports.
  if ($file.StartsWith('tests/fixtures/')) { continue }
  $commands = $ast.FindAll({ param($item) $item -is [Management.Automation.Language.CommandAst] }, $true)
  foreach ($command in $commands) {
    $parts = $command.CommandElements
    if ($command.InvocationOperator -eq 'Dot' -or
        ($command.InvocationOperator -eq 'Ampersand' -and $parts[0] -is [Management.Automation.Language.ParenExpressionAst])) {
      $source = $parts[0]
      $extension = '.ps1'
    } elseif ($command.GetCommandName() -in 'node','node.exe') {
      $source = $parts[1]
      if ($source.Extent.Text -cin '-v','--version','-h','--help','-e','--eval','-p','--print') { continue }
      $extension = '.mjs'
    } else { continue }
    $pipeline = @($source.Pipeline.PipelineElements)
    $call = $pipeline[0]
    $argsList = $call.CommandElements
    if ($source -isnot [Management.Automation.Language.ParenExpressionAst] -or
        $pipeline.Count -ne 1 -or $call -isnot [Management.Automation.Language.CommandAst] -or
        $call.GetCommandName() -ne 'Join-Path' -or $argsList.Count -ne 3 -or
        $argsList[1].VariablePath.UserPath -ne 'PSScriptRoot' -or $argsList[1].Splatted -or
        $argsList[2] -isnot [Management.Automation.Language.StringConstantExpressionAst] -or
        [IO.Path]::GetExtension($argsList[2].Value) -ne $extension) {
      throw ('Unresolved PowerShell dependency: ' + $file + ':' + $command.Extent.StartLineNumber)
    }
    [pscustomobject]@{ file = $file; target = $argsList[2].Value }
  }
}
ConvertTo-Json -Compress -InputObject @($references)
`;

/** @param {string} root @returns {import("./dependency-graph.mjs").ModuleGraph} */
export function powerShellInputs(root) {
  if (process.platform !== "win32") return {};
  const folders = [join(root, "scripts")];
  const fixtures = join(root, "tests/fixtures");
  if (lstatSync(fixtures, { throwIfNoEntry: false })?.isDirectory()) folders.push(fixtures);
  const files = folders.flatMap(folder => readdirSync(folder, { recursive: true, withFileTypes: true }))
    .filter(item => item.isFile() && /\.ps1$/i.test(item.name))
    .map(item => relative(root, join(item.parentPath, item.name)).split(sep).join("/"))
    .sort();
  if (!files.length) return {};
  const windows = process.env.SystemRoot;
  if (!windows || !isAbsolute(windows)) throw new Error("Windows PowerShell requires an absolute SystemRoot.");
  const shell = join(windows, "System32/WindowsPowerShell/v1.0/powershell.exe");
  const result = spawnSync(shell, ["-NoProfile", "-NonInteractive", "-Command", inspect], {
    cwd: root, windowsHide: true, encoding: "utf8", input: JSON.stringify(files), timeout: 10000, stdio: "pipe",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr.trim() || "Unable to parse PowerShell inputs");
  /** @type {unknown} */
  const rows = JSON.parse(result.stdout);
  if (!Array.isArray(rows)) throw new Error("Invalid PowerShell dependency list");
  /** @type {import("./dependency-graph.mjs").ModuleGraph} */
  const graph = {};
  for (const file of files) graph[file] = { imports: [] };
  for (const row of rows) {
    if (!isJsonObject(row) || typeof row.file !== "string" || typeof row.target !== "string")
      throw new Error("Invalid PowerShell dependency");
    const input = graph[row.file];
    const path = posix.join(posix.dirname(row.file), row.target.replaceAll("\\", "/"));
    if (!input || isAbsolute(row.target) || !path.startsWith("scripts/"))
      throw new Error(`Unexpected PowerShell dependency: ${row.file} -> ${row.target}`);
    input.imports.push({ kind: "file", path, external: false });
  }
  return graph;
}
