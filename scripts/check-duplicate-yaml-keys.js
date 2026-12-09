const fs = require("fs");
const { parseAllDocuments } = require("yaml");

const files = process.argv.slice(2);
if (files.length === 0) {
  console.error("Usage: node scripts/check-duplicate-yaml-keys.js <yaml-files...>");
  process.exit(1);
}

let failed = false;

for (const file of files) {
  let source;
  try {
    source = fs.readFileSync(file, "utf8");
  } catch (error) {
    console.error(`${file}: ${error.message}`);
    failed = true;
    continue;
  }

  try {
    const documents = parseAllDocuments(source, {
      prettyErrors: true,
      strict: true,
      uniqueKeys: true,
    });

    for (const document of documents) {
      for (const error of document.errors) {
        failed = true;
        console.error(`${file}: ${error.message}`);
      }
    }
  } catch (error) {
    failed = true;
    console.error(`${file}: ${error.message}`);
  }
}

if (failed) process.exit(1);
console.log("No duplicate YAML keys found.");
