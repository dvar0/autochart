"use strict";

// electron-builder afterPack: on Windows x64, install the verified app-local
// Microsoft VC runtime beside ONNX Runtime's native binding, then run the
// normal packaged-content and runtime-loading gates before optional signing.
const path = require("path");
const { assertPackageContents } = require("./assert-package-contents.cjs");
const { targetArch } = require("./verify-runtime-artifacts.cjs");

module.exports = async (context) => {
  const platform = context.electronPlatformName || process.platform;
  const arch = targetArch(context.arch ?? process.arch);
  const projectDir = context.packager?.info?.projectDir || path.resolve(__dirname, "..");
  if (platform === "win32" && arch === "x64") {
    const { copyVcRuntimeIntoApp } = require("./vc-runtime.cjs");
    copyVcRuntimeIntoApp(context.appOutDir, { projectDir, platform, arch });
  }
  assertPackageContents({
    appOutDir: context.appOutDir,
    platform,
    arch,
    phase: "pre-sign",
  });
};
