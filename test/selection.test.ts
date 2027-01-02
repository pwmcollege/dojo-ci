import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  affected,
  checkoutPatterns,
  dependencies,
  discoverTests,
  loadConfig,
  locked,
  parseConfig,
} from "../src/selection/index.ts";
import { configPath } from "../src/selection/config.ts";

function fixture(t: TestContext) {
  const work = realpathSync(mkdtempSync(join(tmpdir(), "dojo-selection-")));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const root = join(work, "source");

  function write(path: string, contents = "") {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, contents);
    return file;
  }

  function link(file: string, target: string) {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    symlinkSync(target, path);
  }

  const gitEnv = {
    ...process.env,
    HOME: work,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.org",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.org",
  };

  function git(...args: string[]) {
    return execFileSync("git", args, {
      cwd: root,
      env: gitEnv,
      encoding: "utf8",
      stdio: "pipe",
    }).trim();
  }

  function snapshot() {
    git("add", "-f", "-A");
    return git("write-tree");
  }

  const keys = ["a/one", "a/two", "b/three"];
  write("dojo.yml", "modules: [{id: a}, {id: b}]");
  write("a/module.yml", "challenges: [{id: one}, {id: two}]");
  write("b/module.yml", "resources: [{type: challenge, id: three}]");
  for (const key of keys) write(key + "/file", key);

  write("tests/public/a/one/test");
  write(".github/tests/private/a/one/solve");
  write(".github/tests/private/a/two/test_alt");
  write("tests/private/b/three/solve");

  function select(paths: string[], since = "") {
    return affected(root, keys, paths, loadConfig(root), since);
  }

  return { work, root, write, link, keys, git, snapshot, select };
}

test("cache files neither trigger a selection nor add dependencies to a sparse checkout", (t) => {
  const { root, link, write, select } = fixture(t);
  write("a/one/pkg/__pycache__/file.pyc");
  link("a/one/pkg/__pycache__/loop", ".");
  link("a/one/__pycache__/source", "../../../b/three/file");
  assert.deepEqual(select(["a/one/pkg/__pycache__/file.pyc"]), []);
  assert.deepEqual(select(["b/three/file"]), ["b/three"]);
  assert.deepEqual(dependencies(root, "a/one"), ["a/one"]);
  assert.deepEqual(select(["a/one/pkg/file.pyc"]), ["a/one"]);
});

test("both default roots merge by scope, test kind and filename", (t) => {
  const { root, write } = fixture(t);
  write(".github/tests/public/a/one/test_b");
  write("tests/public/a/one/test_a");
  write("tests/private/a/one/test");
  write(".github/tests/private/a/one/test_a");
  write("tests/private/a/one/solve_example");
  write("tests/public/a/one/solve_ignored");
  write("tests/private/a/one/solver");
  write("tests/public/a/one/tests");
  write("tests/public/a/one/test.md");
  write("tests/public/a/one/test_directory/content");

  for (const roots of [
    ["tests", ".github/tests"],
    [".github/tests", "tests"],
  ]) {
    const config = parseConfig({ "tests-dir": roots });
    const scripts = discoverTests(root, "a/one", config);
    assert.deepEqual(
      scripts.map((script) => script.id),
      [
        "public/test",
        "public/test_a",
        "public/test_b",
        "private/test",
        "private/test_a",
        "private/solve",
        "private/solve_example",
      ],
    );
    assert.deepEqual(
      scripts.map((script) => script.solve),
      [false, false, false, false, false, true, true],
    );
  }
});

test("custom roots follow test symlinks while retaining the script path", (t) => {
  const { root, write, link } = fixture(t);
  write("shared/script", "hello");
  link("extra tests/private/a/one/solve_alt", "../../../../shared/script");
  const config = parseConfig({ "tests-dir": "extra tests" });
  const [script] = discoverTests(root, "a/one", config);
  assert.equal(script.path, join(root, "extra tests/private/a/one/solve_alt"));
  assert.equal(script.solve, true);
  assert.equal(script.needsUnlock, false);
});

test("duplicate scripts include both paths", (t) => {
  const { root, write } = fixture(t);
  const left = write("tests/private/a/one/test_health");
  const right = write(".github/tests/private/a/one/test_health");
  assert.throws(
    () => discoverTests(root, "a/one", parseConfig()),
    (error: Error) => {
      assert.match(error.message, /Duplicate script/);
      assert.ok(error.message.includes(left));
      assert.ok(error.message.includes(right));
      return true;
    },
  );
});

test("script discovery reads ciphertext headers without requiring a Git checkout", (t) => {
  const { root, write } = fixture(t);
  write("tests/private/a/one/test", "\0GITCRYPT\0");
  write("tests/private/a/one/solve_b", "\0GITCRYPT");
  write("tests/private/a/one/test_partial", "\0GITCRYP");
  const scripts = discoverTests(root, "a/one", parseConfig());
  assert.deepEqual(
    scripts.filter((script) => script.needsUnlock).map((script) => script.id),
    ["private/test", "private/solve_b"],
  );
});

test("test policies are applied during discovery", (t) => {
  const { root, write } = fixture(t);
  write("tests/private/a/one/test");
  write("tests/private/a/one/solve_slow");
  const config = parseConfig({
    runtime: { "test-timeout": 15, "init-timeout": 0 },
    modules: {
      a: {
        "solve-timeout": 3600,
        challenges: {
          one: { solves: { solve_slow: { timeout: 0, attempts: 2, "ready-port": 80 } } },
        },
      },
    },
  });
  const scripts = discoverTests(root, "a/one", config);
  assert.deepEqual(
    scripts.map((script) => script.timeout),
    [15, 15, 3600, 0],
  );
  assert.deepEqual(
    scripts.map((script) => script.attempts),
    [5, 5, 5, 2],
  );
  assert.deepEqual(
    scripts.map((script) => script.initTimeout),
    [0, 0, 0, 0],
  );
  assert.deepEqual(
    scripts.map((script) => script.readyPort),
    [undefined, undefined, undefined, 80],
  );
});

test("affected selection handles a deleted last script and custom roots", (t) => {
  const { root, write, select } = fixture(t);
  assert.deepEqual(select(["tests/public/a/one/test"]), ["a/one"]);
  assert.deepEqual(select([".github/tests/private/a/two/test_alt"]), ["a/two"]);

  rmSync(join(root, ".github/tests/private/a/one"), { recursive: true });
  assert.deepEqual(select([".github/tests/private/a/one/solve"]), ["a/one"]);

  write(configPath, "tests-dir: [qa, extra]");
  assert.deepEqual(select(["extra/public/a/one/test"]), ["a/one"]);
  assert.deepEqual(select(["qa/private/b/three/solve"]), ["b/three"]);
  assert.deepEqual(select(["tests/public/a/one/test"]), []);
});

test("linked directories, intermediate links and deleted targets select their owners", (t) => {
  const { root, write, link, select } = fixture(t);
  const target = write("shared/commands/tool");
  link("a/two/tools", "../../shared/commands");
  link("tool-alias", "shared/commands/tool");
  const script = "tests/public/a/one/test_extra";
  link(script, "../../../../tool-alias");
  assert.deepEqual(dependencies(root, script), [script, "tool-alias", "shared/commands/tool"]);
  assert.deepEqual(select(["tool-alias"]), ["a/one"]);
  assert.deepEqual(select(["shared/commands/tool"]), ["a/one", "a/two"]);
  assert.deepEqual(select(["shared/commands/new"]), ["a/two"]);

  rmSync(target);
  assert.deepEqual(select(["shared/commands/tool"]), ["a/one", "a/two"]);
});

test("shared checkout inputs, module metadata and linked definitions retain scope", (t) => {
  const { root, write, keys, select, link } = fixture(t);
  write(configPath, "checkout: {include: [shared]}");
  write("shared/file");
  assert.deepEqual(select(["shared/file"]), keys);
  assert.deepEqual(select(["a/module.yml"]), ["a/one", "a/two"]);
  assert.deepEqual(select(["a/two/challenge.yml"]), ["a/two"]);
  assert.deepEqual(select(["README.md"]), []);

  renameSync(join(root, "a/module.yml"), join(root, "module.shared"));
  link("a/module.yml", "../module.shared");
  renameSync(join(root, "dojo.yml"), join(root, "dojo.shared"));
  link("dojo.yml", "dojo.shared");
  assert.deepEqual(select(["module.shared"]), ["a/one", "a/two"]);
  assert.deepEqual(select(["dojo.shared"]), keys);
});

test("presentation-only changes and deleted config entries compare effective settings", (t) => {
  const { git, snapshot, select, write } = fixture(t);
  git("init", "-q");
  const before = snapshot();
  const path = write(configPath, "summary: {mode: full}");
  assert.deepEqual(select([configPath], before), []);
  assert.deepEqual(select([configPath, "b/three/file"], before), ["b/three"]);

  write(configPath, "modules: {a: {attempts: 2}}");
  const configured = snapshot();
  rmSync(path);
  assert.deepEqual(select([configPath], configured), ["a/one", "a/two"]);
});

test("changes to effective per-script settings select only relevant tests", (t) => {
  const { git, snapshot, select, write, keys } = fixture(t);
  git("init", "-q");

  const source = `
modules:
  a:
    solve-timeout: 1200
    challenges:
      two:
        tests: {test_alt: {timeout: 120}}
`;
  write(configPath, source);
  const before = snapshot();

  function compare(next: string) {
    write(configPath, next);
    return select([configPath], before);
  }

  assert.deepEqual(compare("runtime: {solve-timeout: 900}" + source), ["b/three"]);
  assert.deepEqual(compare(source.replace("1200", "1800")), ["a/one"]);
  assert.deepEqual(compare(source.replace("120}", "0}")), ["a/two"]);
  assert.deepEqual(compare(source.replace("120}", "120, ready-port: 1000}")), ["a/two"]);
  assert.deepEqual(compare(source + "        isolate: true"), ["a/two"]);
  assert.deepEqual(compare(source + "        variants: [_first]"), ["a/two"]);

  for (const change of [
    "tests-dir: extra",
    "runtime: {require-solve: true}",
    "runtime: {engine: cli}",
  ]) {
    assert.deepEqual(compare(change + source), keys);
  }
});

test("unavailable and invalid previous config select the full suite", (t) => {
  const { git, snapshot, select, write, keys } = fixture(t);
  git("init", "-q");
  write(configPath, "modules: [");
  const before = snapshot();
  write(configPath, "summary: {mode: auto}");
  for (const since of ["", "missing-ref", before])
    assert.deepEqual(select([configPath], since), keys);
});

test("sparse checkout preserves executable scripts and all transitive prerequisites", (t) => {
  const { root, git, snapshot, write, link } = fixture(t);
  git("init", "-q");
  write(configPath, "checkout: {include: [common, 'tool[1]*?']}");
  write("common/helper", "shared");
  write("tool[1]*?", "literal");
  write("tool1space");
  write("a/two/challenge.yml", "image: fixture:2");
  write(".gitattributes");
  write(".github/tests/.gitattributes");
  write(".git-crypt/keys/fixture");
  write("custom/b.yml", "image: fixture:3");
  link("b/three/challenge.yml", "../../custom/b.yml");
  write("shared/files/abc", "assigned");
  write("shared/skipped", "other");
  link("a/one/resources", "../../shared/files");
  link("shared/alias", "../b/three/file");
  link("tests/public/a/one/test_extra", "../../../../shared/alias");
  chmodSync(join(root, "tests/public/a/one/test"), 0o755);

  const tree = snapshot();
  const config = loadConfig(root);
  const scripts = discoverTests(root, "a/one", config).map((script) => script.path);
  const patterns = checkoutPatterns(root, ["a/one"], scripts, true, config);
  assert.ok(patterns.length);
  assert.deepEqual(patterns, checkoutPatterns(root, ["a/one"], scripts, true, config));
  assert.ok(!checkoutPatterns(root, ["b/three"], [], false, config).includes("/a/one"));

  git("config", "core.sparseCheckout", "true");
  write(".git/info/sparse-checkout", patterns.join("\n") + "\n");
  git("read-tree", "-mu", tree);

  assert.deepEqual(loadConfig(root), config);
  assert.equal(readFileSync(join(root, "tests/public/a/one/test_extra"), "utf8"), "b/three");
  assert.ok(lstatSync(join(root, "tests/public/a/one/test_extra")).isSymbolicLink());
  assert.ok(lstatSync(join(root, "tests/public/a/one/test")).mode & 0o111);
  assert.equal(readFileSync(join(root, "a/one/resources/abc"), "utf8"), "assigned");
  assert.equal(readFileSync(join(root, "b/three/challenge.yml"), "utf8"), "image: fixture:3");

  for (const path of [
    ".gitattributes",
    ".github/tests/.gitattributes",
    ".github/tests/private/a/one/solve",
    ".git-crypt/keys/fixture",
    "common/helper",
    "tool[1]*?",
    "a/two/challenge.yml",
  ]) {
    assert.ok(existsSync(join(root, path)), path);
  }

  for (const path of [
    "tests/private/b/three/solve",
    ".github/tests/private/a/two/test_alt",
    "shared/skipped",
    "a/two/file",
    "tool1space",
  ]) {
    assert.ok(!existsSync(join(root, path)), path);
  }
});

test("missing inputs and explicit full checkout disable sparse patterns", (t) => {
  const { root, link } = fixture(t);
  for (const checkout of [{ mode: "full" }, { include: ["missing"] }]) {
    assert.deepEqual(checkoutPatterns(root, ["a/one"], [], false, parseConfig({ checkout })), []);
  }

  link("a/one/broken", "missing");
  assert.deepEqual(checkoutPatterns(root, ["a/one"], [], false, parseConfig()), []);
});

test("gitlink changes select nested consumers and require full submodule checkout", (t) => {
  const { root, git, select, link } = fixture(t);
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "fixture");
  const revision = git("rev-parse", "HEAD");
  git("update-index", "--add", "--cacheinfo", "160000," + revision + ",library");

  link("a/one/includes", "../../library/index");
  assert.deepEqual(select(["library"]), ["a/one"]);
  assert.deepEqual(checkoutPatterns(root, ["a/two"], [], false, parseConfig()), []);
});

test("encrypted dependencies affect only the assignments that use them", (t) => {
  const { root, git, write, link, keys, snapshot } = fixture(t);
  git("init", "-q");
  write(".gitattributes", "shared/** filter=git-crypt-work\n");
  write("shared/config");
  write("other/config");
  link("a/one/settings", "../../shared/config");
  snapshot();

  for (const mode of ["auto", "full"]) {
    const config = parseConfig({ checkout: { mode } });
    assert.deepEqual(
      keys.map((key) => discoverTests(root, key, config).some((script) => script.needsUnlock)),
      [true, false, false],
    );
  }
  const config = parseConfig({ checkout: { include: ["shared"] } });
  for (const key of keys) {
    assert.ok(discoverTests(root, key, config).every((script) => script.needsUnlock));
  }
});

test("unrelated ciphertext does not force unlocking image-only tasks", (t) => {
  const { git, write, root, snapshot } = fixture(t);
  git("init", "-q");
  write(".gitattributes", "tests/private/** filter=git-crypt\nnotes filter=git-crypt-work\n");
  write("notes");
  rmSync(join(root, "a/one"), { recursive: true });
  snapshot();
  const config = parseConfig();
  assert.ok(discoverTests(root, "a/one", config).every((script) => !script.needsUnlock));
  const patterns = checkoutPatterns(root, ["b/three"], [], true, config);
  assert.ok(patterns.includes("/tests/private"));
  assert.ok(patterns.includes("/notes"));
});

test("real git-crypt filters unlock only the assigned sparse jobs", (t) => {
  if (spawnSync("git-crypt", ["--version"]).error) {
    t.skip("git-crypt unavailable");
    return;
  }

  const { root, work, git, write } = fixture(t);
  const key = join(work, "fixture.key");
  git("init", "-q");
  git("crypt", "init");
  git("crypt", "export-key", key);
  write(".gitattributes", "tests/private/** filter=git-crypt diff=git-crypt\n");
  write("tests/private/a/one/solve_alt", "sample");
  write("tests/private/b/three/solve", "other");
  git("add", "-A");
  git("commit", "-qm", "fixture");

  const config = parseConfig();
  const scripts = discoverTests(root, "a/one", config);
  assert.equal(scripts.length, 3);
  for (const script of scripts) {
    const encrypted = script.name === "solve_alt";
    assert.equal(script.needsUnlock, encrypted);

    const worker = join(work, script.name);
    git("clone", "-q", "--no-checkout", root, worker);
    git("-C", worker, "config", "core.sparseCheckout", "true");

    const patterns = checkoutPatterns(root, ["a/one"], [script.path], script.needsUnlock, config);
    writeFileSync(join(worker, ".git/info/sparse-checkout"), patterns.join("\n") + "\n");
    git("-C", worker, "checkout", "--force");

    assert.equal(existsSync(join(worker, "tests/private/b/three/solve")), encrypted);
    assert.equal(existsSync(join(worker, "b/three/file")), false);
    const assigned = join(worker, "tests/private/a/one/solve_alt");
    if (encrypted) {
      assert.equal(locked(assigned), true);
      const unlock = join(import.meta.dirname, "../src/unlock.ts");
      execFileSync(process.execPath, [unlock], {
        cwd: worker,
        env: { ...process.env, GIT_CRYPT_KEY: readFileSync(key).toString("base64") },
      });
      assert.equal(readFileSync(assigned, "utf8"), "sample");
    } else {
      assert.equal(existsSync(assigned), false);
    }

    const found = discoverTests(worker, "a/one", config);
    assert.ok(found.some((test) => test.id === script.id));
  }
});

test("image-only placements can still check out just their scripts", (t) => {
  const { root, write, git, snapshot } = fixture(t);
  git("init", "-q");
  rmSync(join(root, "a/one"), { recursive: true });
  const tree = snapshot();
  const config = parseConfig();
  const script = discoverTests(root, "a/one", config)[0];
  const patterns = checkoutPatterns(root, ["a/one"], [script.path], false, config);

  assert.ok(patterns.includes("/tests/public/a/one/test"));
  assert.ok(!patterns.includes("/a/one"));
  git("config", "core.sparseCheckout", "true");
  write(".git/info/sparse-checkout", patterns.join("\n") + "\n");
  git("read-tree", "-mu", tree);
  assert.ok(existsSync(script.path));
  assert.ok(!existsSync(join(root, "a/two/file")));
});

test("aliased placements inherit the local owner's encrypted dependency", (t) => {
  const { root, write, git, snapshot } = fixture(t);
  git("init", "-q");
  write(".gitattributes", "b/three/file filter=git-crypt\n");
  snapshot();
  const config = parseConfig();
  assert.ok(discoverTests(root, "a/one", config).every((script) => !script.needsUnlock));
  assert.ok(discoverTests(root, "a/one", config, "b/three").every((script) => script.needsUnlock));
});
