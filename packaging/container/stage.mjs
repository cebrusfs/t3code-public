// Keep the frozen pnpm layout for exactly the packages the server leaves external.
// Reinstalling here would resolve new versions outside the reviewed workspace lockfile.
import { cpSync, lstatSync, mkdirSync, readdirSync, realpathSync, readlinkSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { selectCliRuntimeExternalDependencies } from "../../scripts/lib/cli-external-packages.ts";
import server from "../../apps/server/package.json" with { type: "json" };

const output = "/out/opt/t3";
const store = resolve("node_modules/.pnpm");
const copied = new Set();
const links = [];
// Source maps can embed full source files. Zod ships its TypeScript test fixtures
// under src alongside the compiled runtime in v3 and v4.
const includeRuntimePath = (path) =>
  !path.endsWith(".map") && !/(?:^|\/)node_modules\/zod\/src(?:\/|$)/.test(path);

const copy = (source) => {
  const target = join(output, source);
  mkdirSync(dirname(target), { recursive: true });
  cpSync(source, target, {
    filter: includeRuntimePath,
    recursive: true,
    verbatimSymlinks: true,
    errorOnExist: true,
    force: false,
  });
};

// pnpm keeps a package and links to its dependencies in one virtual store entry.
function visit(path) {
  if (!includeRuntimePath(path)) return;
  const stat = lstatSync(path);
  if (stat.isDirectory()) {
    for (const child of readdirSync(path)) visit(join(path, child));
  } else if (stat.isSymbolicLink()) {
    const target = resolve(dirname(path), readlinkSync(path));
    const [entry] = relative(store, target).split("/");
    if (!entry || entry === ".." || entry === "node_modules") throw new Error("Unexpected link: " + path);
    links.push(path);
    if (copied.has(entry)) return;
    copied.add(entry);
    const directory = join("node_modules/.pnpm", entry);
    copy(directory);
    visit(directory);
  }
}

copy("LICENSE");
copy("apps/server/package.json");
copy("apps/server/dist");
for (const file of ["apps/server/dist/bin.mjs", "apps/server/dist/client/index.html"]) {
  const stat = lstatSync(join(output, file));
  if (!stat.isFile() || stat.size === 0) {
    throw new Error("Invalid staged production file: " + file);
  }
}

for (const name of Object.keys(selectCliRuntimeExternalDependencies(server.dependencies))) {
  const source = join("apps/server/node_modules", name);
  copy(source);
  visit(source);
}
for (const link of links) {
  if (!realpathSync(join(output, link)).startsWith(output + "/")) {
    throw new Error("Runtime link escaped the staged bundle: " + link);
  }
}
