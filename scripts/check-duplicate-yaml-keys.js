const fs = require("fs");

const files = process.argv.slice(2);
if (files.length === 0) {
  console.error("Usage: node scripts/check-duplicate-yaml-keys.js <yaml-files...>");
  process.exit(1);
}

let failed = false;

for (const file of files) {
  const seen = new Map();
  const duplicates = [];
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (!line || /^\s*(?:#|---|\.\.\.)/.test(line) || /^\s/.test(line)) continue;

    const match = line.match(/^([^:#][^:]*?):(?:\s|$)/);
    if (!match) continue;

    const key = match[1].trim();
    if (seen.has(key)) duplicates.push({ key, firstLine: seen.get(key), duplicateLine: index + 1 });
    else seen.set(key, index + 1);
  }

  for (const duplicate of duplicates) {
    failed = true;
    console.error(
      `${file}: duplicate top-level key "${duplicate.key}" at line ${duplicate.duplicateLine} (first defined at line ${duplicate.firstLine})`,
    );
  }
}

if (failed) process.exit(1);
console.log("No duplicate top-level YAML keys found.");
