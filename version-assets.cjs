// Run before publishing. Use --check in CI to catch stale immutable URLs.
const fs = require("node:fs");
const {createHash} = require("node:crypto");
const path = require("node:path");
const index = path.join(__dirname, "index.html");
const html = fs.readFileSync(index, "utf8");
const output = html.replace(/\.\/([\w-]+\.(?:css|js))\?v=[\w.-]+/g, (_, file) => {
  const hash = createHash("sha256").update(fs.readFileSync(path.join(__dirname,file))).digest("hex");
  return "./" + file + "?v=" + hash.slice(0,16);
});
if (process.argv.includes("--check")) {
  if (output !== html) throw new Error("Run node version-assets.cjs before deploying.");
} else fs.writeFileSync(index,output);
