import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import pkg from "../../package.json" with { type: "json" };

test("--version works outside the project directory", async () => {
  const proc = Bun.spawn(
    [process.execPath, resolve(import.meta.dir, "../../src/cli/index.ts"), "--version"],
    { cwd: tmpdir(), stdout: "pipe", stderr: "pipe" },
  );
  expect((await new Response(proc.stdout).text()).trim()).toBe(`shiplog v${pkg.version}`);
  expect(await proc.exited).toBe(0);
});
