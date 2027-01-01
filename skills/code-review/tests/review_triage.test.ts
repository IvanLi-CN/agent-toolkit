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

  test("emits [PIVOT_ALERT] on high rewrite ratio and skips clean linear atomic commits", () => {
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

    const atomicBase = headSha;
    let atomicHead = atomicBase;
    for (let idx = 1; idx <= 8; idx += 1) {
      writeRepoFile(repo, `src/atomic_${idx}.ts`, repeatLines(`export const step${idx}`, 5));
      atomicHead = commit(`atomic ${idx}`);
    }
    const atomic = runJson(`${atomicBase}...${atomicHead}`);
    expect(atomic.commit_count).toBe(8);
    expect(atomic.effective_lines).toBe(40);
    expect(atomic.cumulative_commit_churn).toBe(40);
    expect(atomic.rewrite_ratio).toBe(1);
    expect(atomic.pivot_alert).toBe(false);
    expect(atomic.gear).toBe("gear_1_standard");
    expect(atomic.signals.some((sig) => sig.startsWith("[PIVOT_ALERT]"))).toBe(false);
  });

  test("emits [PIVOT_ALERT] on >= 8 commits only when rewrite_ratio >= 1.5", () => {
    writeRepoFile(repo, "src/core.ts", repeatLines("base", 10));
    const churnBase = commit("churn base");
    for (let idx = 1; idx <= 5; idx += 1) {
      writeRepoFile(repo, `src/part_${idx}.ts`, repeatLines(`part${idx}`, 3));
      commit(`part ${idx}`);
    }
    writeRepoFile(repo, "src/core.ts", repeatLines("rev1", 10));
    commit("rev 1");
    writeRepoFile(repo, "src/core.ts", repeatLines("rev2", 10));
    const sevenCommitSha = commit("rev 2");
    const sevenCommit = runJson(`${churnBase}...${sevenCommitSha}`);
    expect(sevenCommit.commit_count).toBe(7);
    expect(sevenCommit.rewrite_ratio).toBeGreaterThanOrEqual(1.5);
    expect(sevenCommit.rewrite_ratio).toBeLessThan(2.0);
    expect(sevenCommit.pivot_alert).toBe(false);
    expect(sevenCommit.gear).toBe("gear_1_standard");

    writeRepoFile(repo, "src/part_6.ts", repeatLines("part6", 3));
    const eightCommitSha = commit("part 6");
    const eightCommit = runJson(`${churnBase}...${eightCommitSha}`);
    expect(eightCommit.commit_count).toBe(8);
    expect(eightCommit.cumulative_commit_churn).toBe(58);
    expect(eightCommit.effective_lines).toBe(38);
    expect(eightCommit.rewrite_ratio).toBe(1.53);
    expect(eightCommit.pivot_alert).toBe(true);
    expect(eightCommit.gear).toBe("gear_2_full");
    expect(eightCommit.signals.some((sig) => sig.startsWith("[PIVOT_ALERT]"))).toBe(true);
  });

  test("classifies *.test-fixture.*, *.test-helper.*, *.test-utils.*, *.fixture.*, and *.mock.* into test_fixture", () => {
    writeRepoFile(repo, "src/archive.ts", "export const ready = true;\n");
    const baseSha = commit("base");

    writeRepoFile(repo, "src/service.ts", repeatLines("export const svc", 5));
    writeRepoFile(repo, "src/mock.ts", repeatLines("export const raw", 5));
    writeRepoFile(repo, "src/archive.test-fixture.ts", repeatLines("export const f1", 5));
    writeRepoFile(repo, "src/db.test-helper.ts", repeatLines("export const h1", 5));
    writeRepoFile(repo, "src/date.test-utils.ts", repeatLines("export const u1", 5));
    writeRepoFile(repo, "src/user.fixture.ts", repeatLines("export const f2", 5));
    writeRepoFile(repo, "src/client.mock.ts", repeatLines("export const m1", 5));
    writeRepoFile(repo, "apps/web/Panel.mock.tsx", repeatLines("export const m2", 5));
    const headSha = commit("add fixtures and helpers");

    const report = runJson(`${baseSha}...${headSha}`);
    expect(report.buckets.prod_code.files).toBe(2);
    expect(report.buckets.prod_code.changed).toBe(10);
    expect(report.buckets.web_ui.files).toBe(0);
    expect(report.buckets.test_fixture.files).toBe(6);
    expect(report.buckets.test_fixture.changed).toBe(30);
    expect(report.test_to_prod_ratio).toBe(3);
  });

  test("supports external cwd, default range fallback, attention signals, and CLI errors", () => {
    const help = Bun.spawnSync([process.execPath, SCRIPT, "--help"], {
      cwd: caller,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(help.exitCode).toBe(0);
    expect(help.stdout.toString("utf8")).toContain(
      "usage: review_triage.ts [--repo <path>] [--rounds <ref1,ref2,...>] [--json] [diff_range]",
    );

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

  test("classifies impact_categories into production, test, docs, and other without altering routing buckets", () => {
    writeRepoFile(repo, "src/core.ts", repeatLines("export const core", 3));
    writeRepoFile(repo, "src/scripts/business.ts", repeatLines("export const biz", 4));
    writeRepoFile(repo, "package.json", '{\n  "name": "demo",\n  "version": "1.0.0"\n}\n');
    writeRepoFile(repo, "src/unchanged.ts", "export const same = 1;\n");
    const baseSha = commit("base");

    git(repo, "mv", "src/unchanged.ts", "src/renamed.ts");
    writeRepoFile(repo, "src/core.ts", repeatLines("export const coreNext", 6));
    writeRepoFile(repo, "src/scripts/business.ts", repeatLines("export const bizTrimmed", 2));
    writeRepoFile(repo, "apps/web/Dashboard.tsx", repeatLines("export const ui", 5));
    writeRepoFile(repo, "migrations/001_init.sql", repeatLines("SELECT", 3));

    writeRepoFile(repo, "tests/core.test.ts", repeatLines("testCase", 7));
    writeRepoFile(repo, "src/core.test-fixture.ts", repeatLines("fixture", 3));

    writeRepoFile(repo, "README.md", repeatLines("readme", 2));
    writeRepoFile(repo, "docs/guide.md", repeatLines("guide", 4));
    writeRepoFile(repo, "skills/reviewer/SKILL.md", repeatLines("skill", 3));
    writeRepoFile(repo, "LICENSE.txt", "MIT\n");

    writeRepoFile(repo, "package.json", '{\n  "name": "demo-app",\n  "private": true\n}\n');
    writeRepoFile(repo, ".github/workflows/ci.yml", repeatLines("step", 3));
    writeRepoFile(repo, "scripts/helper.sh", repeatLines("echo", 2));
    writeRepoFile(repo, "Dockerfile", repeatLines("FROM", 2));
    writeRepoFile(repo, "tsconfig.build.json", "{\n}\n");

    writeRepoFile(repo, "bun.lock", repeatLines("lock", 20));
    const headSha = commit("categorized changes");

    const report = runJson(`${baseSha}...${headSha}`);
    expect(report.impact_categories).toEqual({
      production: { files: 4, added: 16, removed: 7, changed: 23, net_added: 9 },
      test: { files: 2, added: 10, removed: 0, changed: 10, net_added: 10 },
      docs: { files: 4, added: 10, removed: 0, changed: 10, net_added: 10 },
      other: { files: 5, added: 11, removed: 2, changed: 13, net_added: 9 },
    });
    expect(report.rounds).toEqual([]);
    expect(report.rounds_truncated).toBe(false);

    // Routing buckets keep their existing L1-L5 dispatch contract.
    expect(report.buckets.web_ui.files).toBe(1);
    expect(report.buckets.test_fixture.files).toBe(2);

    const text = runTriage(`${baseSha}...${headSha}`);
    expect(text.code).toBe(0);
    expect(text.stdout).toContain("## Line Impact by Category (vs Base)");
    expect(text.stdout).toContain("| `production` | 4 | +16 | -7 | +9 |");
    expect(text.stdout).toContain("| `test` | 2 | +10 | 0 | +10 |");
    expect(text.stdout).toContain("| `docs` | 4 | +10 | 0 | +10 |");
    expect(text.stdout).toContain("| `other` | 5 | +11 | -2 | +9 |");
    expect(text.stdout).toContain("| **total** | 15 | +47 | -9 | +38 |");
    expect(text.stdout).not.toContain("## Last-3-Rounds Trajectory (vs Base)");
  });

  test("computes --rounds trajectory against a single base, truncates >3 snapshots to the last 3, and rejects invalid specs", () => {
    writeRepoFile(repo, "src/feature.ts", repeatLines("base_line", 10));
    writeRepoFile(repo, "scripts/setup.sh", repeatLines("setup_line", 5));
    const baseSha = commit("base");

    // R0: bloated initial implementation (+40/-10 prod, +8/-5 other)
    writeRepoFile(repo, "src/feature.ts", repeatLines("r0_prod", 40));
    writeRepoFile(repo, "scripts/setup.sh", repeatLines("r0_setup", 8));
    const r0Sha = commit("r0 initial bloat");

    // R1: add heavy test suite (+60/0 test)
    writeRepoFile(repo, "tests/feature.test.ts", repeatLines("r1_test", 60));
    const r1Sha = commit("r1 add tests");

    // R2: compress prod & tests, trim helper script relative to base
    writeRepoFile(
      repo,
      "src/feature.ts",
      `${repeatLines("base_line", 5)}${repeatLines("r2_prod", 17)}`,
    );
    writeRepoFile(repo, "tests/feature.test.ts", repeatLines("r2_test", 25));
    writeRepoFile(repo, "scripts/setup.sh", repeatLines("setup_line", 3));
    const r2Sha = commit("r2 compress");

    // R3: add documentation
    writeRepoFile(repo, "docs/feature.md", repeatLines("r3_doc", 14));
    const r3Sha = commit("r3 docs");

    const report = runJson("--rounds", `${r0Sha},${r1Sha},${r2Sha},HEAD`, `${baseSha}...HEAD`);
    expect(report.base_sha).toBe(baseSha);
    expect(report.rounds_truncated).toBe(true);
    expect(report.rounds.map((round) => ({ label: round.label, sha: round.sha }))).toEqual([
      { label: "R1", sha: r1Sha },
      { label: "R2", sha: r2Sha },
      { label: "R3", sha: r3Sha },
    ]);

    expect(report.rounds[0].impact_categories).toEqual({
      production: { files: 1, added: 40, removed: 10, changed: 50, net_added: 30 },
      test: { files: 1, added: 60, removed: 0, changed: 60, net_added: 60 },
      docs: { files: 0, added: 0, removed: 0, changed: 0, net_added: 0 },
      other: { files: 1, added: 8, removed: 5, changed: 13, net_added: 3 },
    });
    expect(report.rounds[0].total).toEqual({
      files: 3,
      added: 108,
      removed: 15,
      changed: 123,
      net_added: 93,
    });
    expect(report.rounds[0].delta_net_from_prev).toBeNull();

    expect(report.rounds[1].impact_categories).toEqual({
      production: { files: 1, added: 17, removed: 5, changed: 22, net_added: 12 },
      test: { files: 1, added: 25, removed: 0, changed: 25, net_added: 25 },
      docs: { files: 0, added: 0, removed: 0, changed: 0, net_added: 0 },
      other: { files: 1, added: 0, removed: 2, changed: 2, net_added: -2 },
    });
    expect(report.rounds[1].delta_net_from_prev).toEqual({
      production: -18,
      test: -35,
      docs: 0,
      other: -5,
      total: -58,
    });

    expect(report.rounds[2].impact_categories).toEqual({
      production: { files: 1, added: 17, removed: 5, changed: 22, net_added: 12 },
      test: { files: 1, added: 25, removed: 0, changed: 25, net_added: 25 },
      docs: { files: 1, added: 14, removed: 0, changed: 14, net_added: 14 },
      other: { files: 1, added: 0, removed: 2, changed: 2, net_added: -2 },
    });
    expect(report.rounds[2].total).toEqual({
      files: 4,
      added: 56,
      removed: 7,
      changed: 63,
      net_added: 49,
    });
    expect(report.rounds[2].delta_net_from_prev).toEqual({
      production: 0,
      test: 0,
      docs: 14,
      other: 0,
      total: 14,
    });

    const text = runTriage("--rounds", `${r0Sha},${r1Sha},${r2Sha},HEAD`, `${baseSha}...HEAD`);
    expect(text.code).toBe(0);
    expect(text.stdout).toContain("## Last-3-Rounds Trajectory (vs Base)");
    expect(text.stdout).toContain(
      `| Category | R1 (${r1Sha.slice(0, 7)}) | R2 (${r2Sha.slice(0, 7)}) | R3 (${r3Sha.slice(0, 7)}) | Delta Net (last vs prev) |`,
    );
    expect(text.stdout).toContain("| `production` | +40 / -10 / +30 | +17 / -5 / +12 | +17 / -5 / +12 | 0 |");
    expect(text.stdout).toContain("| `test` | +60 / 0 / +60 | +25 / 0 / +25 | +25 / 0 / +25 | 0 |");
    expect(text.stdout).toContain("| `docs` | 0 / 0 / 0 | 0 / 0 / 0 | +14 / 0 / +14 | +14 |");
    expect(text.stdout).toContain("| `other` | +8 / -5 / +3 | 0 / -2 / -2 | 0 / -2 / -2 | 0 |");
    expect(text.stdout).toContain("| **total** | +108 / -15 / +93 | +42 / -7 / +35 | +56 / -7 / +49 | +14 |");

    const labeledTwo = runJson("--rounds", `initial=${r1Sha},current=${r2Sha}`, `${baseSha}...${r2Sha}`);
    expect(labeledTwo.rounds_truncated).toBe(false);
    expect(labeledTwo.rounds.map((round) => round.label)).toEqual(["initial", "current"]);
    expect(labeledTwo.rounds[1].delta_net_from_prev?.total).toBe(-58);

    const singleText = runTriage("--rounds", `only=${r3Sha}`, `${baseSha}...${r3Sha}`);
    expect(singleText.code).toBe(0);
    expect(singleText.stdout).toContain("| **total** | +56 / -7 / +49 | n/a |");

    for (const badSpec of [
      "nonexistent_commit_ref",
      `bad_early_ref,${r1Sha},${r2Sha},${r3Sha}`,
      `=${r1Sha}`,
      "R1=",
      "",
      `${r1Sha},`,
    ]) {
      const failed = runTriage("--rounds", badSpec, `${baseSha}...HEAD`);
      expect(failed.code, `expected failure for --rounds ${JSON.stringify(badSpec)}`).toBe(2);
      expect(failed.stderr).toContain("ERROR");
    }
  });
});
