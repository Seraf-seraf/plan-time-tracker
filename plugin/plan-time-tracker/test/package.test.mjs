import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const pluginRoot = fileURLToPath(new URL("../", import.meta.url));
const repositoryRoot = resolve(pluginRoot, "../..");
const readJson = path => JSON.parse(readFileSync(path, "utf8"));

test("portable package has one manifest with the marketplace identity without deployment bindings", () => {
  const manifest = readJson(join(pluginRoot, "plugin.json"));
  const marketplace = readJson(join(repositoryRoot, ".agents/plugins/marketplace.json"));
  const entry = marketplace.plugins.find(plugin => resolve(repositoryRoot, plugin.source.path) === resolve(pluginRoot));
  assert.ok(entry, "marketplace must resolve to this plugin directory");
  assert.equal(manifest.$schema, "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json");
  assert.equal(manifest.name, entry.name);
  assert.equal(existsSync(join(pluginRoot, ".codex-plugin")), false);
  const extension = manifest.extensions["com.openai"];
  assert.equal(extension.apps, undefined);
  assert.equal(extension.interface.websiteURL, undefined);
  assert.equal(extension.interface.displayName, "Трекер планов");
  assert.equal(existsSync(join(pluginRoot, ".app.json")), false);
  assert.ok(existsSync(join(pluginRoot, "skills/track-plan/SKILL.md")));
  assert.ok(existsSync(join(pluginRoot, "skills/assess-task/SKILL.md")));
  assert.ok(existsSync(join(pluginRoot, "skills/train-model/SKILL.md")));
  assert(extension.interface.capabilities.includes("Локальное обучение ATLM"));
  assert.match(extension.interface.shortDescription, /ATLM/);
  assert.equal(manifest.version, "0.14.1");
  const site = join(repositoryRoot, "sites/plan-time-tracker");
  const lock = readJson(join(site, "package-lock.json"));
  assert.equal(readJson(join(site, "package.json")).version, manifest.version);
  assert.equal(lock.version, manifest.version);
  assert.equal(lock.packages[""].version, manifest.version);
});

test("runtime package survives a tar roundtrip with one manifest and its skills", () => {
  const directory = mkdtempSync(join(tmpdir(), "tracker-package-"));
  const archive = join(directory, "plugin.tar.gz");
  const unpacked = join(directory, "unpacked");
  const runTar = args => {
    const result = spawnSync("tar", args, { encoding: "utf8" });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  try {
    runTar(["-czf", archive, "-C", pluginRoot, "plugin.json", "skills"]);
    const entries = runTar(["-tzf", archive]).trim().split("\n");
    assert.deepEqual(entries.filter(entry => entry.endsWith("plugin.json")), ["plugin.json"]);
    assert.ok(!entries.includes(".app.json"));
    assert.ok(entries.includes("skills/track-plan/SKILL.md"));
    assert.ok(entries.includes("skills/assess-task/SKILL.md"));
    assert.ok(entries.includes("skills/train-model/SKILL.md"));
    assert.ok(!entries.includes("scripts/source-snapshot.mjs"));
    assert.ok(!entries.includes("scripts/observation-queue.mjs"));
    assert.ok(entries.every(entry => !entry.split("/").includes(".codex-plugin")));
    mkdirSync(unpacked);
    runTar(["-xzf", archive, "-C", unpacked]);
    const trainingEntry = "skills/train-model/SKILL.md";
    const trainingSkill = readFileSync(join(unpacked, trainingEntry), "utf8");
    assert.match(trainingSkill, /^---\nname: train-model\ndescription: [^\n]+\n---\n/u);
    const trainingReference = readFileSync(join(unpacked, "skills/train-model/references/training.md"), "utf8");
    assert.match(trainingReference, /^node scripts\/train-atlm\.mjs --dataset \S+ --recipe \S+ --out \S+$/mu);

    const files = readdirSync(unpacked, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile());
    for (const entry of files) {
      const path = join(entry.parentPath, entry.name);
      const contents = readFileSync(path);
      assert.deepEqual(contents, readFileSync(join(pluginRoot, relative(unpacked, path))));
      if (!entry.name.endsWith(".md")) continue;
      for (const [, link] of contents.toString("utf8").matchAll(/\]\(([^\s():#]+\.md)(?:#[^)]*)?\)/gu)) {
        const target = resolve(entry.parentPath, link);
        assert.ok(target.startsWith(join(unpacked, "skills") + "/"), link + " must stay in the packaged skills");
        assert.ok(existsSync(target), relative(unpacked, path) + " links to missing " + link);
      }
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
