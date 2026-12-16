// Prints a markdown table and, when GAS_REPORT_DIR is set, also writes it there.
const fs = require("fs");
const path = require("path");

function writeReport(file, title, header, rows) {
  const lines = [
    `### ${title}`,
    "",
    `| ${header.join(" | ")} |`,
    `|${header.map(() => "---").join("|")}|`,
    ...rows.map((r) => `| ${r.join(" | ")} |`),
    "",
  ];
  const text = lines.join("\n");
  console.log("\n" + text);
  const dir = process.env.GAS_REPORT_DIR;
  if (dir) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  }
}

module.exports = { writeReport };
