import { execFileSync } from "node:child_process";
import { copyFile, cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

// Project the source manifests into a separate install root. Even npm ci --omit=dev
// would install optional peers (notably drizzle-kit and tsx) from the full monorepo.
const output = process.argv[2];
await mkdir(output);
const read = async (path) => JSON.parse(await readFile(path, "utf8"));
async function emit(path, manifest) {
  const target = join(output, path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, JSON.stringify(manifest, null, 2) + "\n");
}

const root = await read("package.json");
const javascript = (path) => path.replace(/\.ts$/, ".js");
const entries = (map) =>
  Object.fromEntries(Object.entries(map).map(([name, path]) => [name, javascript(path)]));

delete root.devDependencies;
delete root["lint-staged"];
root.scripts = Object.fromEntries(
  ["reconcile", "prepare:account-approval-downgrade", "execution"].map((name) => [
    name,
    javascript(root.scripts[name].replace(/^tsx /, "node ")),
  ]),
);

// Ship the prebuilt addon and SDK from the locked build. Their npm packages
// declare an installer and a test injector (which pulls in ESLint) at runtime.
const prebuilt = [
  {
    name: "better-sqlite3",
    files: ["lib", "build/Release/better_sqlite3.node", "LICENSE"],
    omit: "prebuild-install",
  },
  { name: "@getbrevo/brevo", files: ["dist", "LICENSE.md"], omit: "rewire" },
];
const install = structuredClone(root);
const runtimePackages = [];
for (const { name, files, omit } of prebuilt) {
  const dir = `node_modules/${name}`;
  const { main, version, license, dependencies } = await read(`${dir}/package.json`);
  delete dependencies[omit];
  delete install.dependencies[name];
  Object.assign(install.dependencies, dependencies);
  runtimePackages.push({ dir, files, manifest: { name, main, version, license, dependencies } });
}
await emit("package.json", install);

for (const workspace of ["shared", "workflow-engine", "mcp-server", "web-backend"]) {
  const path = `packages/${workspace}/package.json`;
  const manifest = await read(path);
  delete manifest.devDependencies;
  for (const { name } of prebuilt) delete manifest.dependencies[name];
  delete manifest.types;
  manifest.main = javascript(manifest.main);
  manifest.exports = entries(manifest.exports);
  if (manifest.bin) manifest.bin = entries(manifest.bin);
  await emit(path, manifest);
}

await copyFile("package-lock.json", join(output, "package-lock.json"));
execFileSync("npm", ["ci", "--omit=dev"], { cwd: output, stdio: "inherit" });
for (const { dir, files, manifest } of runtimePackages) {
  await emit(`${dir}/package.json`, manifest);
  for (const file of files) await cp(join(dir, file), join(output, dir, file), { recursive: true });
}
await emit("package.json", root);
