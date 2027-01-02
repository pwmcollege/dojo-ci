import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { buildPublication, loadPlacements, treeDigest } from "../src/platform/index.ts";
import { walkContent } from "../src/platform/content.ts";

const pinned = "example.com/fixture/shared:latest@sha256:" + "1".repeat(64);

function fixture(t: TestContext, yaml = "modules: [{id: m, challenges: [{id: c}]}]") {
  const dojo = mkdtempSync(join(tmpdir(), "dojo-platform-test-"));
  t.after(() => rmSync(dojo, { recursive: true, force: true }));

  function path(file: string) {
    return join(dojo, file);
  }

  function write(file: string, bytes: string | Buffer) {
    mkdirSync(dirname(path(file)), { recursive: true });
    writeFileSync(path(file), bytes);
  }

  write("dojo.yml", yaml);
  return { dojo, path, write };
}

test("inherits a shared image and replaces interfaces by placement", (t) => {
  const { dojo, write } = fixture(
    t,
    `
image: example:latest
privileged: true
interfaces: [{service: terminal}]
modules:
  - id: base
    image: ghcr.io/example/all:1
  - id: extra
    challenges:
      - id: five
`,
  );

  write(
    "base/module.yml",
    `
image: fallback
resources:
  - type: header
    content: Text
  - type: challenge
    id: one
    interfaces: []
challenges:
  - id: two
    privileged: false
  - id: three
    interfaces: [{port: 81}, {service: code}]
  - id: four
`,
  );
  write("base/two/challenge.yml", "privileged: true\nimage: unique");
  write("base/three/challenge.yml", "interfaces: [{service: desktop}]");

  const rows = loadPlacements(dojo);
  assert.deepEqual(
    rows.map((r) => [r.key, r.image, r.privileged, r.interfaces]),
    [
      ["base/one", "ghcr.io/example/all:1", true, []],
      ["base/two", "unique", false, [{ service: "terminal" }]],
      ["base/three", "ghcr.io/example/all:1", true, [{ port: 81 }, { service: "code" }]],
      ["base/four", "ghcr.io/example/all:1", true, [{ service: "terminal" }]],
      ["extra/five", "example:latest", true, [{ service: "terminal" }]],
    ],
  );
});

test("keeps default image and built-ins for a directory-free challenge", (t) => {
  const { dojo } = fixture(t);
  const [placement] = loadPlacements(dojo);

  assert.equal(placement.image, "pwncollege/challenge-legacy");
  assert.equal(placement.contentPath, undefined);
  assert.deepEqual(placement.variants, []);
  assert.deepEqual(
    placement.interfaces.map((item) => item.service),
    ["terminal", "code", "desktop"],
  );
});

test("imports use the owner image and variants but retain the local tabs", (t) => {
  const { dojo, write } = fixture(
    t,
    `
id: local
image: common
modules:
  - id: other
    challenges:
      - id: alias
        import: {module: base, challenge: source}
        interfaces: [{port: 82}]
      - id: copy
        import: {challenge: alias}
      - import: {dojo: remote, module: base, challenge: external}
  - id: base
    image: specific
    privileged: true
    challenges: [{id: source}]
`,
  );
  write("base/source/_a/content", "one");
  write("base/source/_b/content", "two");
  const [alias, copy, remote, owner] = loadPlacements(dojo);

  for (const placement of [alias, copy]) {
    assert.equal(placement.privileged, true);
    assert.equal(placement.image, owner.image);
    assert.deepEqual(placement.interfaces, [{ port: 82 }]);
    assert.equal(placement.contentPath, owner.key);
    assert.deepEqual(placement.digests, owner.digests);
  }

  assert.equal(remote.key, "other/external");
  assert.equal(remote.imported, "remote/base/external");
  assert.equal(remote.image, "");
  assert.equal(remote.contentPath, undefined);
});

test("cycles remain unresolved even when the dojo has a default image", (t) => {
  const { dojo } = fixture(
    t,
    `
image: default
modules:
  - id: m
    challenges:
      - id: a
        import: {challenge: b}
      - id: b
        import: {challenge: a}
`,
  );
  const rows = loadPlacements(dojo);
  assert.deepEqual(
    rows.map((row) => row.imported),
    ["m/b", "m/a"],
  );
  assert.ok(rows.every((row) => !row.image));
});

test("collects source locations for invalid tab lists and display-only SSH", (t) => {
  const { dojo, write } = fixture(t, "modules: [{id: m}]");
  write(
    "m/module.yml",
    `interfaces:
  - name: SSH
challenges:
  - id: one
    interfaces: [{service: code, port: 81}]
  - id: two
    interfaces: [{port: 81}, {port: 81}]
`,
  );
  assert.throws(
    () => loadPlacements(dojo),
    (error) => {
      assert.match(String(error), /m\/module.yml:2: interfaces.0: Specify exactly one/);
      assert.match(
        String(error),
        /m\/module.yml:5: challenges.0.interfaces.0: Specify exactly one/,
      );
      assert.match(String(error), /m\/module.yml:7: challenges.1.interfaces.1: Duplicate/);
      return true;
    },
  );
});

for (const [source, expected] of [
  ["id: Bad_ID", /Invalid dojo ID/],
  ["import: remote", /Invalid import/],
  ["modules: [{id: m, import: {path: other}}]", /Invalid import/],
  ["modules: [{id: m, challenges: [{id: c, import: {dojo: two/parts}}]}]", /Invalid import/],
  ["modules: [", /dojo.yml/],
  ["modules: abc", /modules: Expected a list/],
  ["modules: [{}]", /modules.0.id/],
  ["modules: [{id: m}, {id: m}]", /Duplicate module ID/],
  ["modules: [{id: m, challenges: [{}]}]", /Invalid or missing challenge ID/],
  [
    "modules: [{id: m, challenges: [{id: c}], resources: [{id: c, type: challenge}]}]",
    /Duplicate challenge ID/,
  ],
  ["privileged: 1", /privileged/],
  ["image: invalid image", /Invalid image reference/],
  ["interfaces: x", /Expected a list/],
  ["interfaces: [null]", /Expected an interface mapping/],
  ["interfaces: [{port: 0}]", /Invalid interface port/],
  ["interfaces: [{port: 65536}]", /Invalid interface port/],
  ["interfaces: [{service: 4}]", /Invalid interface service/],
  ["interfaces: [{service: upperCase}]", /Invalid interface service/],
  ["interfaces: [{service: code, icon: bad_icon}]", /Invalid interface icon/],
  ['interfaces: [{port: 80, name: " "}]', /Invalid interface name/],
  ["interfaces: [{port: 80, title: extra}]", /Invalid interface field/],
] as const) {
  test("rejects invalid local metadata " + source, (t) => {
    const { dojo } = fixture(t, source);
    assert.throws(() => loadPlacements(dojo), expected);
  });
}

test("inline module and challenge IDs take precedence over nested IDs", (t) => {
  const { dojo, write } = fixture(t, "modules: [{id: m}, {id: n}]");

  write("m/module.yml", "id: old\nchallenges: [{id: c}]");
  write("m/c/challenge.yml", "id: older");
  assert.equal(loadPlacements(dojo)[0].key, "m/c");

  write("m/module.yml", "id: n\nchallenges: [{id: c}]");
  assert.equal(loadPlacements(dojo)[0].key, "m/c");
});

test("selects one root variant, merges directories and replaces conflicting file types", (t) => {
  const { dojo, write, path } = fixture(t);
  write("m/c/common/untouched", "same");
  write("m/c/common/patch", "old");
  write("m/c/common/_nested/file", "nested");
  write("m/c/_regular-file", "file");
  write("m/c/file", "file");
  write("m/c/dir/child", "obsolete");
  write("m/c/_one/common/patch", "new");
  write("m/c/_one/file/child", "fresh");
  write("m/c/_one/dir", "one");
  write("m/c/_two/dir", "two");
  mkdirSync(path("m/c/empty"));
  const [placement] = loadPlacements(dojo);
  const tree = walkContent(dojo, "m/c", "_one");
  assert.deepEqual(placement.variants, ["_one", "_two"]);
  assert.deepEqual(
    Object.fromEntries(
      tree.map((entry) => [
        entry.path,
        entry.directory ? null : readFileSync(entry.source, "utf8"),
      ]),
    ),
    {
      "_regular-file": "file",
      common: null,
      "common/untouched": "same",
      "common/_nested": null,
      "common/_nested/file": "nested",
      "common/patch": "new",
      dir: "one",
      file: null,
      "file/child": "fresh",
      empty: null,
    },
  );
  assert.throws(() => walkContent(dojo, "m/c"), /missing variant/);
  assert.throws(() => walkContent(dojo, "m/c", "_missing"), /missing variant/);
  assert.equal(placement.digests._one, treeDigest(dojo, "m/c", "_one"));
  write("m/c/_two/dir", "modified");
  assert.equal(placement.digests._one, treeDigest(dojo, "m/c", "_one"));
  assert.notEqual(placement.digests._two, treeDigest(dojo, "m/c", "_two"));
  write("m/c/common/untouched", "changed");
  assert.notEqual(placement.digests._one, treeDigest(dojo, "m/c", "_one"));
});

test("Python caches never select a variant or change the challenge digest", (t) => {
  const { dojo, path, write } = fixture(t);
  write("m/c/__pycache__/server.cpython-314.pyc", "local bytecode");
  assert.equal(loadPlacements(dojo)[0].contentPath, undefined);

  write("m/c/server.py", "source");
  write("m/c/lesson.pyc", "intentional standalone bytecode");
  write("m/c/pkg/module.py", "module");
  write("shared/data", "shared");
  symlinkSync("../../shared", path("m/c/shared"));

  const [original] = loadPlacements(dojo);
  assert.deepEqual(original.variants, []);
  assert.equal(original.digests[""], treeDigest(dojo, "m/c"));

  write("m/c/pkg/__pycache__/module.pyc", "nested");
  write("shared/__pycache__/other.pyc", "cached");
  symlinkSync(".", path("shared/__pycache__/loop"));
  assert.deepEqual(loadPlacements(dojo), [original]);
  assert.deepEqual(
    walkContent(dojo, "m/c").map(({ path }) => path),
    ["lesson.pyc", "pkg", "pkg/module.py", "server.py", "shared", "shared/data"],
  );

  write("m/c/_a/data", "a");
  write("m/c/_b/data", "b");
  write("m/c/_a/__pycache__/hidden.pyc", "cached");
  const [updated] = loadPlacements(dojo);
  assert.deepEqual(updated.variants, ["_a", "_b"]);
  assert.equal(updated.digests._a, treeDigest(dojo, "m/c", "_a"));
  assert.ok(existsSync(path("m/c/__pycache__/server.cpython-314.pyc")));
});

test("tree fingerprints include resolved binary files and empty directories, ignoring metadata", (t) => {
  const { dojo, write, path } = fixture(t);
  const bytes = Buffer.alloc(600000, 137);
  write("shared/source", bytes);
  mkdirSync(path("m/c"), { recursive: true });
  symlinkSync("../../shared", path("m/c/dir"));
  symlinkSync("../../shared/source", path("m/c/file"));
  const first = treeDigest(dojo, "m/c");

  rmSync(path("m/c/file"));
  write("m/c/file", bytes);
  chmodSync(path("m/c/file"), 0o755);
  assert.equal(treeDigest(dojo, "m/c"), first);

  mkdirSync(path("m/c/empty"));
  assert.notEqual(treeDigest(dojo, "m/c"), first);
  rmSync(path("m/c/empty"), { recursive: true });
  bytes[bytes.length - 1] = 9;
  write("shared/source", bytes);
  assert.notEqual(treeDigest(dojo, "m/c"), first);
});

test("rejects unresolved, cyclic and out-of-tree links", (t) => {
  const { dojo, path } = fixture(t);
  mkdirSync(path("m/c"), { recursive: true });

  for (const [target, message] of [
    ["absent", /ENOENT/],
    [".", /cycle/],
    ["../../..", /leaves the repository/],
  ] as const) {
    symlinkSync(target, path("m/c/link"));
    assert.throws(() => treeDigest(dojo, "m/c"), message);
    rmSync(path("m/c/link"));
  }
});

const platform = process.env.DOJO_CI_PLATFORM;
const publish = platform ? test : test.skip;

publish(
  "builds the real upstream package with shared content, tabs and two variants",
  async (t) => {
    const { dojo, write, path } = fixture(t);
    const definition = `image: ${pinned}
modules: [{id: m, challenges: [{id: c}, {id: image-only}]}]
`;
    write("dojo.yml", definition);
    write("shared", Buffer.alloc(17000, 0xaf));
    write("m/c/_a/patch", "one");
    write("m/c/_b/patch", "two");
    symlinkSync("../../shared", path("m/c/binary"));
    mkdirSync(path("m/c/empty"));
    const original = await buildPublication(dojo, platform);
    assert.equal(original.build.paths, 1);
    assert.equal(original.build.images, 1);
    assert.ok(original.build.bytes > 0 && original.build.compressed > 0);
    assert.match(original.build.content!, /^[a-f0-9]{64}$/);
    assert.deepEqual(original.placements[0].digests, loadPlacements(dojo)[0].digests);
    assert.equal(original.placements[1].contentPath, undefined);
    assert.deepEqual(original, await buildPublication(dojo, platform));

    write("m/c/__pycache__/a.pyc", "local");
    write("m/c/_a/__pycache__/b.pyc", "local");
    write("m/image-only/__pycache__/c.pyc", "local");
    assert.deepEqual(await buildPublication(dojo, platform), original);
    assert.ok(existsSync(path("m/c/_a/__pycache__/b.pyc")));

    write("dojo.yml", definition + "interfaces: [{port: 80}, {service: terminal}]");
    const changed = await buildPublication(dojo, platform);
    assert.equal(changed.build.content, original.build.content);
    assert.notEqual(changed.build.metadata, original.build.metadata);
  },
);

publish("builds metadata-only dojos and reports unresolved imports", async (t) => {
  const { dojo } = fixture(
    t,
    `image: ${pinned}
modules:
  - id: m
    challenges:
      - id: c
      - import: {dojo: remote, module: m, challenge: c}
        id: imported
`,
  );
  const { build, placements } = await buildPublication(dojo, platform);
  assert.equal(build.paths, 0);
  assert.equal(build.bytes, 0);
  assert.equal(build.compressed, 0);
  assert.equal(build.content, undefined);
  assert.deepEqual(build.imports, ["remote/m/c"]);
  assert.equal(placements[1].image, "");
});

publish("declared text files are generated only in the disposable snapshot", async (t) => {
  const { dojo, path } = fixture(
    t,
    `image: ${pinned}
modules: [{id: m, challenges: [{id: c}]}]
files: [{type: text, path: m/c/generated, content: hello}]
`,
  );
  const { build } = await buildPublication(dojo, platform);
  assert.equal(build.paths, 1);
  assert.equal(existsSync(path("m/c/generated")), false);
});

publish("annotates an upstream rejection of a legacy SSH tab", async (t) => {
  const { dojo } = fixture(
    t,
    `image: ${pinned}
interfaces:
  - name: SSH
modules: []
`,
  );
  await assert.rejects(
    buildPublication(dojo, platform),
    /dojo.yml:3: interfaces.0: Specify exactly one interface/,
  );
});

publish("enforces the site limit for declared page files", async (t) => {
  const { dojo, write } = fixture(t, "pages: [lesson]\nmodules: []");
  write("lesson.md", Buffer.alloc(1024 ** 2));
  await buildPublication(dojo, platform);
  write("lesson.md", Buffer.alloc(1024 ** 2 + 1));
  await assert.rejects(buildPublication(dojo, platform), /1 MiB/);
});

test("a variant directory can shadow the last regular file with an empty directory", (t) => {
  const { dojo, path, write } = fixture(t);
  write("m/c/resource", "base");
  mkdirSync(path("m/c/_empty/resource"), { recursive: true });

  const [placement] = loadPlacements(dojo);
  assert.equal(placement.contentPath, "m/c");
  assert.deepEqual(placement.variants, ["_empty"]);
  assert.equal(placement.digests._empty, treeDigest(dojo, "m/c", "_empty"));
});

publish("respects upstream precedence and ignored legacy fields", async (t) => {
  const { dojo, write } = fixture(
    t,
    `id: local
type: public
password: old
comparator: ignored
image: ${pinned}
modules:
  - id: m
    interfaces: [{service: terminal}]
    challenges:
      - id: c
        privileged: false
`,
  );
  write("m/module.yml", "id: prior\ninterfaces: [{name: SSH}]");
  write("m/c/challenge.yml", "id: shadowed\nprivileged: true");

  const { placements } = await buildPublication(dojo, platform);
  assert.deepEqual(placements, loadPlacements(dojo));
  assert.equal(placements[0].key, "m/c");
  assert.equal(placements[0].privileged, false);
  assert.deepEqual(placements[0].interfaces, [{ service: "terminal" }]);
});

test("explicit local selection hashes the owner of a selected alias and skips unrelated trees", (t) => {
  const { dojo, path, write } = fixture(
    t,
    `
image: single
modules:
  - id: m
    challenges:
      - id: alias
        import: {challenge: c}
      - id: c
      - id: unrelated
`,
  );
  write("m/c/_one/hello", "one");
  write("m/c/_two/hello", "two");
  mkdirSync(path("m/unrelated"));
  symlinkSync("absent", path("m/unrelated/broken"));

  const rows = loadPlacements(dojo, ["m/alias"]);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].contentPath, "m/c");
  assert.deepEqual(rows[0].variants, ["_one", "_two"]);
  assert.equal(rows[0].digests._one, treeDigest(dojo, "m/c", "_one"));
  assert.deepEqual(rows[1].digests, rows[0].digests);
  assert.deepEqual(rows[2].digests, {});
  assert.throws(() => loadPlacements(dojo), /ENOENT/);
});

test("a changed shared file invalidates all consumers on the next inventory", (t) => {
  const { dojo, path, write } = fixture(
    t,
    "modules: [{id: m, challenges: [{id: one}, {id: two}]}]",
  );
  write("shared", "first");
  for (const key of ["one", "two"]) {
    mkdirSync(path("m/" + key), { recursive: true });
    symlinkSync("../../shared", path("m/" + key + "/content"));
  }

  const before = loadPlacements(dojo);
  write("shared", "second");
  const after = loadPlacements(dojo);

  assert.equal(before[0].digests[""], before[1].digests[""]);
  assert.notEqual(after[0].digests[""], before[0].digests[""]);
  assert.equal(after[0].digests[""], after[1].digests[""]);
});

publish("keeps one shared image and owner tree across local imports", async (t) => {
  const { dojo, write } = fixture(
    t,
    `image: ${pinned}
modules:
  - id: m
    challenges:
      - id: copy
        import: {challenge: original}
        interfaces: [{service: terminal}]
      - id: original
        interfaces: [{port: 80}]
`,
  );
  write("m/original/file", "owner");
  write("m/copy/file", "ignored");
  const { build, placements } = await buildPublication(dojo, platform);
  assert.equal(build.images, 1);
  assert.equal(build.paths, 1);
  assert.deepEqual(build.imports, []);
  assert.deepEqual(placements, loadPlacements(dojo));
  assert.equal(placements[0].contentPath, "m/original");
  assert.equal(placements[0].digests[""], treeDigest(dojo, "m/original"));
});
