import { afterEach, expect, test } from "bun:test";
import crypto from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  getWorkerBuildCacheDir,
  getWorkerBuildCacheRoot,
  removeUnusedBuilds,
  restoreCachedBuild,
  storeBuild,
} from "../src/WorkerBuildCache";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

/** A project with one source file, a finished build of it and the metafile esbuild wrote for it. */
const built = () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "worker-build-cache-"));
  roots.push(root);
  writeFileSync(path.join(root, "worker.ts"), "export default {};\n");
  const outdir = path.join(root, "out");
  mkdirSync(outdir);
  writeFileSync(path.join(outdir, "worker.js"), "built from worker.ts");
  const metafile = path.join(root, "meta.json");
  // Paths as esbuild reports them, relative to its working directory, and a virtual module.
  writeFileSync(metafile, JSON.stringify({ inputs: { "worker.ts": {}, "wrangler:modules-watch": {} } }));
  const cacheDir = getWorkerBuildCacheDir(root, "build-key", "wrangler");
  return { root, outdir, metafile, cacheDir };
};

test("a build is restored while its inputs are unchanged, even when only their mtimes moved", () => {
  const { root, outdir, metafile, cacheDir } = built();
  storeBuild(cacheDir, outdir, metafile, [root]);
  const next = path.join(root, "next-run");
  expect(restoreCachedBuild(cacheDir, next)).toBe(true);
  expect(readFileSync(path.join(next, "worker.js"), "utf8")).toBe("built from worker.ts");
  // Touched, with the same content: still the same build.
  const later = new Date(Date.now() + 60_000);
  utimesSync(path.join(root, "worker.ts"), later, later);
  expect(restoreCachedBuild(cacheDir, path.join(root, "third-run"))).toBe(true);
});

test("a changed or removed input builds again", () => {
  const { root, outdir, metafile, cacheDir } = built();
  storeBuild(cacheDir, outdir, metafile, [root]);
  writeFileSync(path.join(root, "worker.ts"), "export default { changed: true };\n");
  expect(restoreCachedBuild(cacheDir, path.join(root, "changed"))).toBe(false);
  expect(existsSync(path.join(root, "changed"))).toBe(false);
  storeBuild(cacheDir, outdir, metafile, [root]);
  rmSync(path.join(root, "worker.ts"));
  expect(restoreCachedBuild(cacheDir, path.join(root, "removed"))).toBe(false);
});

test("storing a build removes those unused for three days, and keeps one that was used since", () => {
  const { root, outdir, metafile, cacheDir } = built();
  const used = getWorkerBuildCacheDir(root, "used", "wrangler");
  const unused = getWorkerBuildCacheDir(root, "unused", "wrangler");
  const fourDaysAgo = new Date(Date.now() - 4 * 24 * 60 * 60 * 1000);
  for (const directory of [used, unused]) storeBuild(directory, outdir, metafile, [root]);
  for (const directory of [used, unused]) utimesSync(directory, fourDaysAgo, fourDaysAgo);
  expect(restoreCachedBuild(used, path.join(root, "next-run"))).toBe(true);
  storeBuild(cacheDir, outdir, metafile, [root]);
  expect([cacheDir, used, unused].map((directory) => existsSync(directory))).toEqual([true, true, false]);
});

test("only the 200 builds used last are kept", () => {
  const { root } = built();
  const cacheRoot = getWorkerBuildCacheRoot(root);
  const now = Date.now();
  for (let age = 0; age < 203; age++) {
    const directory = path.join(cacheRoot, `build-${age}`);
    mkdirSync(directory, { recursive: true });
    const usedAt = new Date(now - age * 1000);
    utimesSync(directory, usedAt, usedAt);
  }
  removeUnusedBuilds(cacheRoot, now);
  expect(existsSync(path.join(cacheRoot, "build-199"))).toBe(true);
  for (const age of [200, 201, 202]) expect(existsSync(path.join(cacheRoot, `build-${age}`))).toBe(false);
});

test("a build with no inputs to check is never cached", () => {
  const { root, outdir, cacheDir } = built();
  const empty = path.join(root, "empty-meta.json");
  writeFileSync(empty, JSON.stringify({ inputs: { "wrangler:modules-watch": {} } }));
  storeBuild(cacheDir, outdir, empty, [root]);
  expect(restoreCachedBuild(cacheDir, path.join(root, "next-run"))).toBe(false);
});

/** A build whose worker imports a Wasm module, which Wrangler collects outside esbuild's inputs. */
const builtWithModule = (importer = 'import wasm from "./lib/reader.wasm?module";\nexport default { wasm };\n') => {
  const project = built();
  mkdirSync(path.join(project.root, "lib"));
  const module = path.join(project.root, "lib/reader.wasm");
  writeFileSync(module, new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
  writeFileSync(path.join(project.root, "worker.ts"), importer);
  const hash = crypto.createHash("sha1").update(readFileSync(module)).digest("hex");
  writeFileSync(
    project.metafile,
    JSON.stringify({
      inputs: {
        "worker.ts": { imports: [{ path: `./${hash}-reader.wasm`, kind: "import-statement", external: true }] },
      },
    }),
  );
  return { ...project, module };
};

test("a build is kept while the modules Wrangler collected are unchanged, and built again when one changes", () => {
  const { root, outdir, metafile, cacheDir, module } = builtWithModule();
  storeBuild(cacheDir, outdir, metafile, [root]);
  expect(restoreCachedBuild(cacheDir, path.join(root, "unchanged"))).toBe(true);
  writeFileSync(module, new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1]));
  expect(restoreCachedBuild(cacheDir, path.join(root, "changed"))).toBe(false);
});

test("a build with a collected module that can't be traced to its file is never cached", () => {
  const { root, outdir, metafile, cacheDir } = builtWithModule("export default {};\n");
  storeBuild(cacheDir, outdir, metafile, [root]);
  expect(restoreCachedBuild(cacheDir, path.join(root, "next-run"))).toBe(false);
});

test("an entry written before collected modules were recorded is built again", () => {
  const { root, outdir, metafile, cacheDir } = built();
  storeBuild(cacheDir, outdir, metafile, [root]);
  const manifest = path.join(cacheDir, "manifest.json");
  const { inputs } = JSON.parse(readFileSync(manifest, "utf8")) as { inputs: unknown };
  writeFileSync(manifest, JSON.stringify({ inputs }));
  expect(restoreCachedBuild(cacheDir, path.join(root, "next-run"))).toBe(false);
});
