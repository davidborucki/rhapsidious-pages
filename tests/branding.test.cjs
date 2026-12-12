const {test} = require("node:test");
const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const {join} = require("node:path");
const {createHash} = require("node:crypto");
const read = file => readFileSync(join(__dirname, "..", file));

test("Voxxly uses the approved three-V artwork, including cached clients' PNG paths", () => {
  // Fingerprints of the vector master and its approved raster exports.
  const marks = {
    "legal-assets/voxxly-mark.svg": "8513af0a879837b6e2e0afe36903ca0b4b9f3acf79d0c740ac367998c4833b0f",
    "legal-assets/voxxly-touch.png": "fe92b8b848ed560c8e83cacf0f26ddfa7ff3aa26e3dd3efa3b928d8d1d99bb5b",
    "assets/voxxly-logo-192.png": "af0b4815b52712e09121d0c2fcc182bd0c7407c690dc7480174d2582e89da0da",
    "assets/voxxly-logo-384.png": "de50a0921e6b4c717da158c15f2a9bbc98f981faf0b2d838791266c8c7abdf49"
  };
  for (const [name, hash] of Object.entries(marks)) {
    assert.equal(createHash("sha256").update(read(name)).digest("hex"), hash, name);
  }
});

test("the app and all public pages share the Voxxly header, favicon and home screen icon", () => {
  for (const dir of [".", "support", "copyright-takedown", "terms-of-service", "privacy-policy"]) {
    const html = read(join(dir, "index.html")).toString();
    const assets = (dir === "." ? "." : "..") + "/legal-assets/";
    assert.match(html, /<title>[^<]*Voxxly[^<]*<\/title>/);
    assert.ok(html.match(/<header\b[^>]*>[\s\S]*?<\/header>/)?.[0].includes('src="' + assets + 'voxxly-mark.svg"'), dir);
    for (const [rel, name] of [["icon", "voxxly-mark.svg"], ["apple-touch-icon", "voxxly-touch.png"]]) {
      const link = html.match(new RegExp('<link rel="' + rel + '"[^>]+>'))?.[0];
      assert.ok(link?.includes('href="' + assets + name + '"'), dir + " " + rel);
    }
  }
});
