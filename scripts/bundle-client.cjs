/**
 * Bundles the compiled client (dist/client, CommonJS from tsc) into one self-contained file,
 * dist/client/bundle.js, which is what package.json sends to players. A player's game loads only
 * the files the manifest lists, so a client split into modules that require each other fails to
 * start ("Cannot find module './ui.js'") and the player is refused. This keeps every module in one
 * file with a tiny require of its own. No dependencies: plain Node.
 */
"use strict";
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const distClient = path.join(root, "dist", "client");
const entry = path.join(distClient, "client", "index.js");
const out = path.join(distClient, "bundle.js");

const modules = new Map(); // id (path relative to dist/client, forward slashes) -> source
function idOf(file) {
  return path.relative(distClient, file).split(path.sep).join("/");
}
function add(file) {
  const id = idOf(file);
  if (modules.has(id)) return id;
  if (!fs.existsSync(file)) throw new Error(`bundle-client: missing ${file}`);
  const source = fs.readFileSync(file, "utf8").replace(/\n\/\/# sourceMappingURL=.*$/m, "");
  modules.set(id, null);
  const rewritten = source.replace(/require\((["'])([^"']+)\1\)/g, (match, _q, spec) => {
    if (!spec.startsWith(".")) throw new Error(`bundle-client: ${id} requires "${spec}", which is not part of the client`);
    let target = path.resolve(path.dirname(file), spec);
    if (!target.endsWith(".js")) target += ".js";
    return `__cfrpRequire(${JSON.stringify(add(target))})`;
  });
  modules.set(id, rewritten);
  return id;
}
const entryId = add(entry);

let body = '"use strict";\n// Commonwealth Frontier RP client, bundled by scripts/bundle-client.cjs. Do not edit.\n(function () {\n';
body += "  const __cfrpDefs = Object.create(null);\n  const __cfrpCache = Object.create(null);\n";
body += "  function __cfrpRequire(id) {\n    const cached = __cfrpCache[id];\n    if (cached) return cached.exports;\n";
body += "    const def = __cfrpDefs[id];\n    if (!def) throw new Error(`[cfrp] client bundle has no module ${id}`);\n";
body += "    const module = { exports: {} };\n    __cfrpCache[id] = module;\n    def(module, module.exports, __cfrpRequire);\n    return module.exports;\n  }\n";
for (const [id, source] of modules) {
  body += `  __cfrpDefs[${JSON.stringify(id)}] = function (module, exports, require) {\n${source}\n  };\n`;
}
body += `  __cfrpRequire(${JSON.stringify(entryId)});\n})();\n`;
fs.writeFileSync(out, body);
console.log(`bundle-client: ${modules.size} module(s) -> ${path.relative(root, out)} (${body.length} bytes)`);
