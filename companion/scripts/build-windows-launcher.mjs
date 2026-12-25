import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform === "win32") {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const compiler = ["Framework64", "Framework"]
    .map((folder) => path.join(process.env.SystemRoot, "Microsoft.NET", folder, "v4.0.30319", "csc.exe"))
    .find(existsSync);
  if (!compiler) throw new Error("RLCD Deck launcher requires the Windows .NET Framework 4 C# compiler.");
  const build = path.join(root, "build");
  mkdirSync(build, { recursive: true });
  writeFileSync(path.join(build, "node-path.txt"), process.execPath, "utf8");
  execFileSync(compiler, [
    "/nologo", "/target:winexe", "/optimize+", "/codepage:65001",
    "/reference:System.Windows.Forms.dll", "/win32icon:assets\\rlcd-deck.ico",
    "/resource:build\\node-path.txt,NodePath", "/out:dist\\RLCD Deck.exe",
    "scripts\\RlcdDeckLauncher.cs",
  ], { cwd: root, windowsHide: true, stdio: "inherit", env: { ...process.env, TEMP: build, TMP: build } });
  console.log("Built dist/RLCD Deck.exe");
}
