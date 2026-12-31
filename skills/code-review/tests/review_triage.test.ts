/** Behavior tests for the deterministic cleanroom code-review triage helper. */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { TriageReport } from "../scripts/review_triage.ts";

const SCRIPT = resolve(import.meta.dir, "..", "scripts", "review_triage.ts");

function gitEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.startsWith("GIT_")) {
      env[key] = value;
    }
  }
  return {
    ...env,
    GIT_AUTHOR_NAME: "Fixture Author",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture Author",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    GIT_CONFIG_NOSYSTEM: "1",
    HOME: tmpdir(),
  };
}

function git(repo: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], {
    cwd: repo,
    env: gitEnv(),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString("utf8")}`);
  }
  return result.stdout.toString("utf8").trim();
}

function writeRepoFile(repo: string, rel: string, content: string | Uint8Array): void {
  const target = join(repo, rel);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}

function repeatLines(prefix: string, count: number): string {
  return Array.from({ length: count }, (_, index) => `${prefix}_${index}\n`).join("");
}

describe("review_triage.ts", () => {
  let root = "";
  let repo = "";
  let caller = "";

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "review-triage-test-"));
    repo = join(root, "repo");
    caller = join(root, "outside-caller");
    mkdirSync(repo, { recursive: true });
    mkdirSync(caller, { recursive: true });
    git(repo, "init", "-b", "main");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function commit(message: string): string {
    git(repo, "add", "-A");
    git(repo, "commit", "-m", message);
    return git(repo, "rev-parse", "HEAD");
  }

  function runTriage(...args: string[]): { code: number; stdout: string; stderr: string } {
    const result = Bun.spawnSync([process.execPath, SCRIPT, "--repo", repo, ...args], {
      cwd: caller,
      env: gitEnv(),
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      code: result.exitCode,
      stdout: result.stdout.toString("utf8"),
      stderr: result.stderr.toString("utf8"),
    };
  }

  function runJson(...args: string[]): TriageReport {
    const result = runTriage("--json", ...args);
    expect(result.code, `stdout=${result.stdout}\nstderr=${result.stderr}`).toBe(0);
    return JSON.parse(result.stdout) as TriageReport;
  }

  test("classifies buckets, excludes noise/binaries, and separates pure R100 renames", () => {
    writeRepoFile(repo, "src/old.ts", repeatLines("export const a =", 5));
    writeRepoFile(repo, "src/app.ts", "export const v = 1;\n");
    const baseSha = commit("base");

    git(repo, "mv", "src/old.ts", "src/new.ts");
    writeRepoFile(repo, "src/app.ts", "export const v = 2;\nexport const w = 3;\n");
    writeRepoFile(repo, "apps/web/Editor.tsx", "export function Editor() { return null; }\n");
    writeRepoFile(repo, "apps/web/README.md", "# Web app\n");
    writeRepoFile(repo, "apps/web/Editor.test.tsx", "test('ok', () => {});\n");
    writeRepoFile(repo, "docs/guide.md", "# Guide\n");
    writeRepoFile(repo, ".claude/skills/helper/SKILL.md", "# Helper\n");
    writeRepoFile(repo, "AGENTS.md", "# Rules\n");
    writeRepoFile(repo, "bun.lock", repeatLines("lock", 50));
    writeRepoFile(repo, "package-lock.json", "{}\n");
    writeRepoFile(repo, "dist/app.min.js", "var a=1;\n");
    writeRepoFile(repo, "vendor/dep.go", "package dep\n");
    writeRepoFile(repo, "static/app.js.map", "{}\n");
    writeRepoFile(repo, "assets/icon.bin", new Uint8Array([0, 1, 2, 3]));
    const headSha = commit("changes");

    const report = runJson(`${baseSha}...${headSha}`);
    expect(report.buckets.prod_code.files).toBe(1);
    expect(report.buckets.web_ui.files).toBe(1);
    expect(report.buckets.test_fixture.files).toBe(1);
    expect(report.buckets.doc_skill_ops.files).toBe(4);
    expect(report.effective_files).toBe(7);

    expect(report.pure_renames).toEqual([
      { old_path: "src/old.ts", new_path: "src/new.ts", status: "R100" },
    ]);

    const excluded = Object.fromEntries(report.excluded_files.map((entry) => [entry.path, entry.reason]));
    expect(excluded["bun.lock"]).toBe("lockfile");
    expect(excluded["package-lock.json"]).toBe("lockfile");
    expect(excluded["dist/app.min.js"]).toBe("build_or_vendor");
    expect(excluded["vendor/dep.go"]).toBe("build_or_vendor");
    expect(excluded["static/app.js.map"]).toBe("generated_or_minified");
    expect(excluded["assets/icon.bin"]).toBe("binary");
  });

  test("routes gear_0_micro and upgrades on substantive doc changes", () => {
    writeRepoFile(repo, "src/util.ts", "export function add(a: number, b: number) { return a + b; }\n");
    const baseSha = commit("base");

    writeRepoFile(repo, "src/util.ts", "export function add(a: number, b: number) { return Number(a) + Number(b); }\n");
    const microSha = commit("tiny fix");
    const micro = runJson(`${baseSha}...${microSha}`);
    expect(micro.gear).toBe("gear_0_micro");
    expect(micro.recommended_layers).toEqual(["L1+L2"]);
    expect(micro.pivot_alert).toBe(false);

    writeRepoFile(repo, "docs/notes.md", repeatLines("doc line", 12));
    const docSha = commit("substantive doc");
    const upgraded = runJson(`${microSha}...${docSha}`);
    expect(upgraded.gear).toBe("gear_1_standard");
    expect(upgraded.recommended_layers).toEqual(["L1+L2+L3", "L4"]);
    expect(upgraded.substantive_doc).toBe(true);
  });

  test("routes gear_1_standard with web_ui and substantive doc", () => {
    writeRepoFile(repo, "src/api.ts", "export const ok = true;\n");
    const baseSha = commit("base");

    writeRepoFile(repo, "src/api.ts", repeatLines("export const a =", 20));
    writeRepoFile(repo, "apps/web/Panel.tsx", repeatLines("const x =", 20));
    writeRepoFile(repo, "tests/api.test.ts", repeatLines("test =", 15));
    writeRepoFile(repo, "docs/design.md", repeatLines("note", 15));
    const headSha = commit("standard change");

    const report = runJson(`${baseSha}...${headSha}`);
    expect(report.gear).toBe("gear_1_standard");
    expect(report.recommended_layers).toEqual(["L1+L2+L3", "L4"]);
    expect(report.dispatch_plan.some((item) => item.includes("UI checks"))).toBe(true);
  });

  test("routes gear_2_full on large diffs and on migration files", () => {
    writeRepoFile(repo, "src/engine.ts", "export const init = 0;\n");
    const baseSha = commit("base");

    writeRepoFile(repo, "src/engine.ts", repeatLines("export const line", 210));
    writeRepoFile(repo, "apps/web/View.tsx", repeatLines("const row", 10));
    writeRepoFile(repo, "docs/runbook.md", repeatLines("step", 15));
    const bigSha = commit("large feature");
    const big = runJson(`${baseSha}...${bigSha}`);
    expect(big.gear).toBe("gear_2_full");
    expect(big.recommended_layers).toEqual(["L1", "L2", "L3", "L4", "L5"]);

    writeRepoFile(repo, "migrations/001_init.sql", "CREATE TABLE items (id INT);\n");
    const migSha = commit("add migration");
    const mig = runJson(`${bigSha}...${migSha}`);
    expect(mig.has_migration).toBe(true);
    expect(mig.gear).toBe("gear_2_full");
    expect(mig.recommended_layers).toContain("L2");
    expect(mig.signals.some((sig) => sig.startsWith("[MIGRATION]"))).toBe(true);
  });

  test("emits [PIVOT_ALERT] on high rewrite ratio and on >= 8 commits", () => {
    writeRepoFile(repo, "src/service.ts", repeatLines("value", 20));
    const baseSha = commit("base");

    let headSha = baseSha;
    for (let round = 1; round <= 4; round += 1) {
      writeRepoFile(repo, "src/service.ts", repeatLines(`round${round}`, 20));
      headSha = commit(`rewrite ${round}`);
    }

    const report = runJson(`${baseSha}...${headSha}`);
    expect(report.commit_count).toBe(4);
    expect(report.rewrite_ratio).toBeGreaterThanOrEqual(2.0);
    expect(report.pivot_alert).toBe(true);
    expect(report.gear).toBe("gear_2_full");
    expect(report.signals.some((sig) => sig.startsWith("[PIVOT_ALERT]"))).toBe(true);

    const textResult = runTriage(`${baseSha}...${headSha}`);
    expect(textResult.code).toBe(0);
    expect(textResult.stdout).toContain("[PIVOT_ALERT]");

    writeRepoFile(repo, "src/small.ts", "export const a = 0;\n");
    const smallBase = commit("small base");
    let smallHead = smallBase;
    for (let idx = 1; idx <= 8; idx += 1) {
      writeRepoFile(repo, "src/small.ts", `export const a = ${idx};\n`);
      smallHead = commit(`bump ${idx}`);
    }
    const many = runJson(`${smallBase}...${smallHead}`);
    expect(many.commit_count).toBe(8);
    expect(many.pivot_alert).toBe(true);
    expect(many.gear).toBe("gear_2_full");
  });

  test("supports external cwd, default range fallback, attention signals, and CLI errors", () => {
    const help = Bun.spawnSync([process.execPath, SCRIPT, "--help"], {
      cwd: caller,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(help.exitCode).toBe(0);
    expect(help.stdout.toString("utf8")).toContain("usage: review_triage.ts");

    const badFlag = runTriage("--unknown");
    expect(badFlag.code).toBe(2);

    writeRepoFile(repo, "src/only.ts", "export const x = 1;\n");
    commit("initial");

    const noBase = runTriage();
    expect(noBase.code).toBe(2);
    expect(noBase.stderr).toContain("neither origin/main nor HEAD~1 exists");

    writeRepoFile(repo, "src/only.ts", "export const x = 2;\n");
    commit("second");
    const fallback = runJson();
    expect(fallback.diff_range).toBe("HEAD~1...HEAD");
    expect(fallback.gear).toBe("gear_0_micro");

    git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
    writeRepoFile(repo, "docs/manual.md", repeatLines("manual line", 105));
    writeRepoFile(repo, "tests/only.test.ts", repeatLines("test case", 105));
    commit("docs and heavy tests");

    const withOrigin = runJson();
    expect(withOrigin.diff_range).toBe("origin/main...HEAD");
    expect(withOrigin.signals.some((sig) => sig.startsWith("[DOC_BLOAT]"))).toBe(true);
    expect(withOrigin.signals.some((sig) => sig.startsWith("[TEST_HEAVY]"))).toBe(true);
    expect(withOrigin.test_to_prod_ratio).toBeNull();
  });
});
