// Electron test harnesses bundle the app with esbuild, which doesn't know
// Vite's `?worker&inline` and `?inline` imports. Give them a worker that fails
// to start, so the app takes its main-thread path, as it does where workers are
// missing, and inline `?inline` assets as data URLs, as Vite does.
const path = require("node:path");
const fs = require("node:fs");

module.exports = {
  name: "vite-inline-worker",
  setup(build) {
    build.onResolve({ filter: /\?worker&inline$/ }, (args) => ({ path: args.path, namespace: "vite-inline-worker" }));
    build.onLoad({ filter: /.*/, namespace: "vite-inline-worker" }, () => ({
      contents: 'export default class { constructor() { throw new Error("Workers are not bundled in tests."); } }',
      loader: "js",
    }));
    build.onResolve({ filter: /\?inline$/ }, (args) => {
      const request = args.path.slice(0, -"?inline".length);
      const file = request.startsWith(".")
        ? path.resolve(args.resolveDir, request)
        : require.resolve(request, { paths: [args.resolveDir] });
      return { path: file, namespace: "vite-inline-asset" };
    });
    build.onLoad({ filter: /.*/, namespace: "vite-inline-asset" }, (args) => ({
      contents: fs.readFileSync(args.path),
      loader: "dataurl",
    }));
  },
};
