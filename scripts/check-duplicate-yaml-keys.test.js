const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "egaop-yaml-"));
const duplicateFile = path.join(directory, "nested-duplicate.yaml");

fs.writeFileSync(
  duplicateFile,
  "parent:\n  child: one\n  child: two\n",
  "utf8",
);

const result = spawnSync(
  process.execPath,
  ["scripts/check-duplicate-yaml-keys.js", duplicateFile],
  { encoding: "utf8" },
);

fs.rmSync(directory, { recursive: true, force: true });

assert.notStrictEqual(result.status, 0, "nested duplicate key must fail");
assert.match(result.stderr, /duplicate|duplicated/i);
console.log("Negative duplicate-key test passed.");
