#!/usr/bin/env bun
/** Deterministic Git diff and commit-churn triage for cleanroom code reviews. */

import { existsSync } from "node:fs";
import { extname, resolve } from "node:path";
import { parseArgs } from "node:util";

const LOCKFILE_NAMES = new Set([
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lock",
  "bun.lockb",
  "cargo.lock",
  "uv.lock",
  "poetry.lock",
  "pipfile.lock",
  "gemfile.lock",
  "composer.lock",
  "go.sum",
  "flake.lock",
  "podfile.lock",
  "package.resolved",
  "mix.lock",
  "pubspec.lock",
  "gradle.lockfile",
  "packages.lock.json",
]);

const BUILD_VENDOR_DIRS = new Set([
  "vendor",
  "third_party",
  "node_modules",
  "dist",
  "build",
  "out",
  "target",
  ".next",
  ".nuxt",
  ".output",
  ".cache",
  ".generated",
  "coverage",
  "__pycache__",
  "storybook-static",
  "generated",
]);

const GENERATED_MINIFIED_SUFFIXES = [
  ".min.js",
  ".min.mjs",
  ".min.cjs",
  ".min.css",
  ".map",
  ".snap",
  ".pb.go",
  "_pb2.py",
  "_pb2.pyi",
  ".pb.ts",
  ".g.dart",
  ".freezed.dart",
  ".generated.ts",
  ".generated.js",
  ".generated.go",
  ".generated.cs",
  ".gen.go",
  ".gen.ts",
  ".designer.cs",
];

const TEST_DIRS = new Set([
  "e2e",
  "system-tests",
  "__tests__",
  "tests",
  "test",
  "fixtures",
  "__fixtures__",
  "__mocks__",
]);

const WEB_UI_PREFIXES = [
  "apps/web/",
  "apps/chrome-extension/",
  "web/",
  "frontend/",
  "client/",
  "ui/",
];

const WEB_UI_EXTENSIONS = new Set([".tsx", ".jsx", ".vue", ".svelte"]);

const DOC_ROOT_FILES_LOWER = new Set([
  "agents.md",
  "claude.md",
  "readme.md",
  "contributing.md",
  "coding_standards.md",
]);

const DOC_SKILL_OPS_DIRS = new Set([
  "skills",
  ".agents",
  ".claude",
  "agents",
  "docs",
  "ops",
  "deploy",
  "infrastructure",
]);

const DOC_EXTENSIONS = new Set([".md", ".mdx"]);

const BUCKET_NAMES = ["prod_code", "web_ui", "test_fixture", "doc_skill_ops"] as const;
type BucketName = (typeof BUCKET_NAMES)[number];

const TEST_FILE_RE =
  /(?:\.(?:test|spec|test-fixture|test-helper|test-utils|fixture|mock)\.[^.]+$|^test_.*\.py$|_test\.py$|_test\.go$|\.test\.sh$|^test_.*\.sh$|_test\.sh$)/i;

const USAGE = "usage: review_triage.ts [--repo <path>] [--json] [diff_range]";

export interface BucketSummary {
  files: number;
  added: number;
  removed: number;
  changed: number;
  net_added: number;
}

export interface ExcludedFile {
  path: string;
  reason: "binary" | "lockfile" | "build_or_vendor" | "generated_or_minified";
}

export interface PureRename {
  old_path: string;
  new_path: string;
  status: string;
}

export type Gear = "gear_0_micro" | "gear_1_standard" | "gear_2_full";

export interface TriageReport {
  repo_root: string;
  diff_range: string;
  base_sha: string;
  head_sha: string;
  merge_base: string;
  effective_files: number;
  total_added: number;
  total_removed: number;
  effective_lines: number;
  buckets: Record<BucketName, BucketSummary>;
  excluded_files: ExcludedFile[];
  pure_renames: PureRename[];
  has_migration: boolean;
  substantive_doc: boolean;
  test_to_prod_ratio: number | null;
  doc_net_added: number;
  commit_count: number;
  cumulative_commit_churn: number;
  rewrite_ratio: number;
  pivot_alert: boolean;
  gear: Gear;
  recommended_layers: string[];
  dispatch_plan: string[];
  signals: string[];
}

export class TriageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TriageError";
  }
}

function normalizePosix(path: string): string {
  return path.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");
}

function round2(numerator: number, denominator: number): number {
  return Math.round((numerator * 100) / denominator) / 100;
}

function splitTwoTabs(line: string): [string, string, string] | undefined {
  const first = line.indexOf("\t");
  if (first === -1) return undefined;
  const second = line.indexOf("\t", first + 1);
  if (second === -1) return undefined;
  return [line.slice(0, first), line.slice(first + 1, second), line.slice(second + 1)];
}

function runGit(
  repoRoot: string,
  args: string[],
  check = true,
): { code: number; stdout: string; stderr: string } {
  const result = Bun.spawnSync(["git", "-c", "core.quotepath=false", ...args], {
    cwd: repoRoot,
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = result.stdout.toString("utf8");
  const stderr = result.stderr.toString("utf8");
  if (check && result.exitCode !== 0) {
    throw new TriageError(`git ${args.join(" ")} failed: ${stderr.trim() || `exit ${result.exitCode}`}`);
  }
  return { code: result.exitCode, stdout, stderr };
}

function verifyCommit(repoRoot: string, ref: string): string {
  if (!ref || ref.startsWith("-")) {
    throw new TriageError(`invalid Git ref: ${JSON.stringify(ref)}`);
  }
  const result = runGit(repoRoot, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], false);
  if (result.code !== 0) {
    throw new TriageError(`cannot resolve commit ref ${JSON.stringify(ref)}`);
  }
  return result.stdout.trim();
}

function resolveRange(
  repoRoot: string,
  rawRange: string | undefined,
): { diffRange: string; baseSha: string; headSha: string; mergeBase: string } {
  let range = rawRange;
  if (range === undefined) {
    if (runGit(repoRoot, ["rev-parse", "--verify", "--quiet", "origin/main^{commit}"], false).code === 0) {
      range = "origin/main...HEAD";
    } else if (runGit(repoRoot, ["rev-parse", "--verify", "--quiet", "HEAD~1^{commit}"], false).code === 0) {
      range = "HEAD~1...HEAD";
    } else {
      throw new TriageError(
        "neither origin/main nor HEAD~1 exists; pass an explicit diff_range such as <base>...<head>",
      );
    }
  }

  const tripleIndex = range.indexOf("...");
  if (tripleIndex !== -1) {
    const left = range.slice(0, tripleIndex) || "HEAD";
    const right = range.slice(tripleIndex + 3) || "HEAD";
    if (right.includes("...")) {
      throw new TriageError(`invalid diff_range: ${JSON.stringify(range)}`);
    }
    const leftSha = verifyCommit(repoRoot, left);
    const rightSha = verifyCommit(repoRoot, right);
    const mergeBase = runGit(repoRoot, ["merge-base", leftSha, rightSha]).stdout.trim();
    return { diffRange: range, baseSha: mergeBase, headSha: rightSha, mergeBase };
  }

  const doubleIndex = range.indexOf("..");
  if (doubleIndex !== -1) {
    const left = range.slice(0, doubleIndex) || "HEAD";
    const right = range.slice(doubleIndex + 2) || "HEAD";
    if (right.includes("..")) {
      throw new TriageError(`invalid diff_range: ${JSON.stringify(range)}`);
    }
    const leftSha = verifyCommit(repoRoot, left);
    const rightSha = verifyCommit(repoRoot, right);
    return { diffRange: range, baseSha: leftSha, headSha: rightSha, mergeBase: leftSha };
  }

  const leftSha = verifyCommit(repoRoot, range);
  const rightSha = verifyCommit(repoRoot, "HEAD");
  const mergeBase = runGit(repoRoot, ["merge-base", leftSha, rightSha]).stdout.trim();
  return { diffRange: `${range}...HEAD`, baseSha: mergeBase, headSha: rightSha, mergeBase };
}

function exclusionReason(path: string, isBinary: boolean): ExcludedFile["reason"] | undefined {
  if (isBinary) return "binary";
  const posix = normalizePosix(path);
  const parts = posix.split("/").filter(Boolean);
  if (parts.length === 0) return undefined;
  const basenameLower = parts[parts.length - 1].toLowerCase();
  if (LOCKFILE_NAMES.has(basenameLower)) return "lockfile";
  if (parts.slice(0, -1).some((part) => BUILD_VENDOR_DIRS.has(part.toLowerCase()))) {
    return "build_or_vendor";
  }
  if (GENERATED_MINIFIED_SUFFIXES.some((suffix) => basenameLower.endsWith(suffix))) {
    return "generated_or_minified";
  }
  return undefined;
}

function classifyBucket(path: string): BucketName {
  const posix = normalizePosix(path);
  const parts = posix.split("/").filter(Boolean);
  const basenameLower = (parts[parts.length - 1] ?? "").toLowerCase();
  const dirPartsLower = parts.slice(0, -1).map((part) => part.toLowerCase());
  const ext = extname(basenameLower).toLowerCase();
  const posixLower = posix.toLowerCase();

  if (dirPartsLower.some((part) => TEST_DIRS.has(part)) || TEST_FILE_RE.test(basenameLower)) {
    return "test_fixture";
  }

  const isDocFile = DOC_EXTENSIONS.has(ext) || DOC_ROOT_FILES_LOWER.has(basenameLower);
  if (
    !isDocFile &&
    (WEB_UI_PREFIXES.some((prefix) => posixLower.startsWith(prefix)) || WEB_UI_EXTENSIONS.has(ext))
  ) {
    return "web_ui";
  }

  if (
    DOC_ROOT_FILES_LOWER.has(basenameLower) ||
    dirPartsLower.some((part) => DOC_SKILL_OPS_DIRS.has(part)) ||
    DOC_EXTENSIONS.has(ext)
  ) {
    return "doc_skill_ops";
  }

  return "prod_code";
}

function isMigrationFile(path: string, bucket: BucketName): boolean {
  if (bucket === "test_fixture") return false;
  const posix = normalizePosix(path);
  const dirPartsLower = posix.split("/").filter(Boolean).slice(0, -1).map((part) => part.toLowerCase());
  return dirPartsLower.includes("migrations") || posix.toLowerCase().endsWith(".sql");
}

function parseNameStatusZ(output: string): Map<string, { status: string; oldPath?: string }> {
  const tokens = output.split("\0");
  const entries = new Map<string, { status: string; oldPath?: string }>();
  let index = 0;
  while (index < tokens.length) {
    const status = tokens[index++];
    if (!status) continue;
    if (status.startsWith("R") || status.startsWith("C")) {
      if (index + 1 >= tokens.length) break;
      const oldPath = tokens[index++];
      const newPath = tokens[index++];
      entries.set(newPath, { status, oldPath });
    } else {
      if (index >= tokens.length) break;
      const filePath = tokens[index++];
      entries.set(filePath, { status });
    }
  }
  return entries;
}

interface NumstatRow {
  addedStr: string;
  removedStr: string;
  oldPath?: string;
  newPath: string;
}

function parseDiffNumstatZ(output: string): NumstatRow[] {
  const tokens = output.split("\0");
  const rows: NumstatRow[] = [];
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index++];
    if (!token) continue;
    const fields = splitTwoTabs(token);
    if (!fields) break;
    const [addedStr, removedStr, pathField] = fields;
    if (pathField === "") {
      if (index + 1 >= tokens.length) break;
      const oldPath = tokens[index++];
      const newPath = tokens[index++];
      rows.push({ addedStr, removedStr, oldPath, newPath });
    } else {
      rows.push({ addedStr, removedStr, newPath: pathField });
    }
  }
  return rows;
}

function parseCommitChurn(
  repoRoot: string,
  mergeBase: string,
  headSha: string,
): { commitCount: number; cumulativeChurn: number } {
  const { stdout } = runGit(repoRoot, [
    "log",
    "--no-merges",
    "--numstat",
    "-M",
    "-z",
    "--format=COMMIT:%H",
    `${mergeBase}..${headSha}`,
  ]);
  const tokens = stdout.split("\0");
  let commitCount = 0;
  let cumulativeChurn = 0;
  let afterCommitHeader = false;
  let index = 0;
  while (index < tokens.length) {
    let token = tokens[index++];
    if (afterCommitHeader && token.startsWith("\n")) {
      token = token.slice(1);
      afterCommitHeader = false;
    }
    if (!token) continue;
    if (token.startsWith("COMMIT:")) {
      commitCount += 1;
      afterCommitHeader = true;
      continue;
    }
    const fields = splitTwoTabs(token);
    if (!fields) continue;
    const [addedStr, removedStr, pathField] = fields;
    let targetPath = pathField;
    if (pathField === "") {
      if (index + 1 >= tokens.length) break;
      index += 1;
      targetPath = tokens[index++];
    }
    const isBinary = addedStr === "-" || removedStr === "-";
    if (exclusionReason(targetPath, isBinary) !== undefined) continue;
    cumulativeChurn += Number.parseInt(addedStr, 10) + Number.parseInt(removedStr, 10);
  }
  return { commitCount, cumulativeChurn };
}

function buildRouting(params: {
  effectiveFiles: number;
  effectiveLines: number;
  hasMigration: boolean;
  pivotAlert: boolean;
  substantiveDoc: boolean;
  buckets: Record<BucketName, BucketSummary>;
}): { gear: Gear; recommendedLayers: string[]; dispatchPlan: string[] } {
  const { effectiveFiles, effectiveLines, hasMigration, pivotAlert, substantiveDoc, buckets } = params;
  const hasCode = buckets.prod_code.files > 0 || buckets.web_ui.files > 0 || hasMigration;
  const hasWebUi = buckets.web_ui.files > 0;
  const hasTests = buckets.test_fixture.files > 0;

  if (effectiveLines < 30 && effectiveFiles <= 1 && !hasMigration && !substantiveDoc && !pivotAlert) {
    const uiNote = hasWebUi ? " (include UI checks for touched web_ui)" : "";
    return {
      gear: "gear_0_micro",
      recommendedLayers: ["L1+L2"],
      dispatchPlan: [`1 merged read-only subagent: L1+L2${uiNote}`],
    };
  }

  if (effectiveLines <= 200 && !hasMigration && !pivotAlert) {
    const uiNote = hasWebUi ? " (include UI checks for touched web_ui)" : "";
    const recommendedLayers = ["L1+L2+L3"];
    const dispatchPlan = [`1 merged read-only subagent: L1+L2+L3${uiNote}`];
    if (substantiveDoc) {
      recommendedLayers.push("L4");
      dispatchPlan.push("1 read-only subagent: L4 (doc/skill/ops dry-run)");
    }
    return { gear: "gear_1_standard", recommendedLayers, dispatchPlan };
  }

  const recommendedLayers = ["L1"];
  const dispatchPlan = ["1 read-only subagent: L1 (zero-base reconstruction & pivot hygiene)"];
  if (hasCode) {
    recommendedLayers.push("L2");
    dispatchPlan.push("1 read-only subagent: L2 (cross-boundary contracts, concurrency/resource safety & runtime truth)");
  }
  if (hasTests || effectiveLines >= 80) {
    recommendedLayers.push("L3");
    dispatchPlan.push("1 read-only subagent: L3 (three-point test ruler, volume compression & flake gate)");
  }
  if (substantiveDoc) {
    recommendedLayers.push("L4");
    dispatchPlan.push("1 read-only subagent: L4 (doc/skill/ops state-machine dry-run)");
  }
  if (hasWebUi) {
    recommendedLayers.push("L5");
    dispatchPlan.push("1 read-only subagent: L5 (client/UI interaction state & repo domain overlay)");
  }
  return { gear: "gear_2_full", recommendedLayers, dispatchPlan };
}

function emptyBuckets(): Record<BucketName, BucketSummary> {
  return {
    prod_code: { files: 0, added: 0, removed: 0, changed: 0, net_added: 0 },
    web_ui: { files: 0, added: 0, removed: 0, changed: 0, net_added: 0 },
    test_fixture: { files: 0, added: 0, removed: 0, changed: 0, net_added: 0 },
    doc_skill_ops: { files: 0, added: 0, removed: 0, changed: 0, net_added: 0 },
  };
}

export function analyzeRepo(repoPath: string, rawRange?: string): TriageReport {
  if (!repoPath) {
    throw new TriageError("repository path must not be empty");
  }
  const candidate = resolve(repoPath);
  if (!existsSync(candidate)) {
    throw new TriageError(`repository path does not exist: ${candidate}`);
  }
  const repoRoot = resolve(runGit(candidate, ["rev-parse", "--show-toplevel"]).stdout.trim());
  const { diffRange, baseSha, headSha, mergeBase } = resolveRange(repoRoot, rawRange);

  const statusMap = parseNameStatusZ(
    runGit(repoRoot, ["diff", "--name-status", "-M", "-z", baseSha, headSha]).stdout,
  );
  const numstatRows = parseDiffNumstatZ(
    runGit(repoRoot, ["diff", "--numstat", "-M", "-z", baseSha, headSha]).stdout,
  );

  const buckets = emptyBuckets();
  const excludedFiles: ExcludedFile[] = [];
  const pureRenames: PureRename[] = [];
  let hasMigration = false;
  let totalAdded = 0;
  let totalRemoved = 0;

  for (const row of numstatRows) {
    const isBinary = row.addedStr === "-" || row.removedStr === "-";
    const added = isBinary ? 0 : Number.parseInt(row.addedStr, 10);
    const removed = isBinary ? 0 : Number.parseInt(row.removedStr, 10);
    const statusEntry = statusMap.get(row.newPath) ?? { status: "M", oldPath: row.oldPath };
    const oldPath = row.oldPath ?? statusEntry.oldPath;

    if (statusEntry.status === "R100" && ((added === 0 && removed === 0) || isBinary)) {
      pureRenames.push({
        old_path: normalizePosix(oldPath ?? ""),
        new_path: normalizePosix(row.newPath),
        status: statusEntry.status,
      });
      continue;
    }

    const reason = exclusionReason(row.newPath, isBinary);
    if (reason !== undefined) {
      excludedFiles.push({ path: normalizePosix(row.newPath), reason });
      continue;
    }

    const bucketName = classifyBucket(row.newPath);
    const stats = buckets[bucketName];
    stats.files += 1;
    stats.added += added;
    stats.removed += removed;
    stats.changed = stats.added + stats.removed;
    stats.net_added = stats.added - stats.removed;
    totalAdded += added;
    totalRemoved += removed;
    if (isMigrationFile(row.newPath, bucketName)) {
      hasMigration = true;
    }
  }

  const effectiveFiles = BUCKET_NAMES.reduce((sum, name) => sum + buckets[name].files, 0);
  const effectiveLines = totalAdded + totalRemoved;
  const prodLines = buckets.prod_code.changed + buckets.web_ui.changed;
  const testLines = buckets.test_fixture.changed;
  const testToProdRatio = prodLines > 0 ? round2(testLines, prodLines) : testLines === 0 ? 0 : null;
  const docNetAdded = buckets.doc_skill_ops.net_added;
  const substantiveDoc = buckets.doc_skill_ops.changed > 10;

  const { commitCount, cumulativeChurn } = parseCommitChurn(repoRoot, mergeBase, headSha);
  const rewriteRatio = commitCount > 0 ? round2(cumulativeChurn, Math.max(effectiveLines, 1)) : 0;
  const pivotAlert = (commitCount >= 3 && rewriteRatio >= 2.0) || (commitCount >= 8 && rewriteRatio >= 1.5);

  const signals: string[] = [];
  if (pivotAlert) {
    signals.push(
      `[PIVOT_ALERT] Rewrite churn detected (commits=${commitCount}, rewrite_ratio=${rewriteRatio}, cumulative_churn=${cumulativeChurn}, effective_lines=${effectiveLines})`,
    );
  }
  if (hasMigration) {
    signals.push("[MIGRATION] Migration or SQL files modified; require L2 schema and runtime-contract review");
  }
  if (docNetAdded >= 100) {
    signals.push(`[DOC_BLOAT] High doc/skill/ops net growth (+${docNetAdded} lines); inspect for unrequested bloat`);
  }
  const testNetAdded = buckets.test_fixture.net_added;
  if (testNetAdded >= 100 && (prodLines === 0 || testNetAdded >= 3 * Math.max(prodLines, 1))) {
    signals.push(
      `[TEST_HEAVY] Test net growth (+${testNetAdded} lines) is disproportionate to prod change (${prodLines} lines); apply L3 three-point test ruler and volume compression`,
    );
  }

  const { gear, recommendedLayers, dispatchPlan } = buildRouting({
    effectiveFiles,
    effectiveLines,
    hasMigration,
    pivotAlert,
    substantiveDoc,
    buckets,
  });

  return {
    repo_root: repoRoot,
    diff_range: diffRange,
    base_sha: baseSha,
    head_sha: headSha,
    merge_base: mergeBase,
    effective_files: effectiveFiles,
    total_added: totalAdded,
    total_removed: totalRemoved,
    effective_lines: effectiveLines,
    buckets,
    excluded_files: excludedFiles,
    pure_renames: pureRenames,
    has_migration: hasMigration,
    substantive_doc: substantiveDoc,
    test_to_prod_ratio: testToProdRatio,
    doc_net_added: docNetAdded,
    commit_count: commitCount,
    cumulative_commit_churn: cumulativeChurn,
    rewrite_ratio: rewriteRatio,
    pivot_alert: pivotAlert,
    gear,
    recommended_layers: recommendedLayers,
    dispatch_plan: dispatchPlan,
    signals,
  };
}

export function renderText(report: TriageReport): string {
  const ratioText = report.test_to_prod_ratio === null ? "n/a (test-only)" : report.test_to_prod_ratio.toFixed(2);
  const lines = [
    "# Review Triage",
    "",
    `- **Range:** \`${report.diff_range}\` (\`${report.base_sha.slice(0, 12)}..${report.head_sha.slice(0, 12)}\`)`,
    `- **Gear:** \`${report.gear}\` (${report.recommended_layers.join(", ")})`,
    `- **Effective diff:** ${report.effective_files} file(s), +${report.total_added}/-${report.total_removed} (${report.effective_lines} lines)`,
    `- **Churn:** ${report.commit_count} commit(s), cumulative ${report.cumulative_commit_churn} lines, rewrite ratio ${report.rewrite_ratio.toFixed(2)}`,
    `- **Flags:** has_migration=${report.has_migration}, substantive_doc=${report.substantive_doc}, pivot_alert=${report.pivot_alert}, doc_net_added=${report.doc_net_added}, test_to_prod_ratio=${ratioText}`,
    `- **Filtered out:** ${report.excluded_files.length} excluded file(s), ${report.pure_renames.length} pure R100 rename(s)`,
    "",
    "| Bucket | Files | Added | Removed | Changed | Net |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const name of BUCKET_NAMES) {
    const stats = report.buckets[name];
    lines.push(`| \`${name}\` | ${stats.files} | ${stats.added} | ${stats.removed} | ${stats.changed} | ${stats.net_added} |`);
  }
  lines.push("", "## Dispatch Plan", "");
  for (const step of report.dispatch_plan) {
    lines.push(`- ${step}`);
  }
  if (report.signals.length > 0) {
    lines.push("", "## Attention Signals", "");
    for (const signal of report.signals) {
      lines.push(`- ${signal}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

export function main(args: string[] = Bun.argv.slice(2)): number {
  let values: { repo: string; json: boolean; help: boolean };
  let positionals: string[];
  try {
    const parsed = parseArgs({
      args,
      allowPositionals: true,
      strict: true,
      options: {
        repo: { type: "string", default: "." },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
    values = parsed.values;
    positionals = parsed.positionals;
  } catch (error) {
    console.error(`ERROR ${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
    return 2;
  }

  if (values.help) {
    if (args.length !== 1) {
      console.error(USAGE);
      return 2;
    }
    console.log(USAGE);
    return 0;
  }

  if (positionals.length > 1) {
    console.error(`ERROR expected at most one diff_range\n${USAGE}`);
    return 2;
  }

  try {
    const report = analyzeRepo(values.repo, positionals[0]);
    if (values.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      process.stdout.write(renderText(report));
    }
    return 0;
  } catch (error) {
    console.error(`ERROR ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
}

if (import.meta.main) {
  process.exitCode = main();
}
