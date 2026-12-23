// The browser host keeps the vocals transcriber off WebGPU when the adapter
// has no "shader-f16" (its graphs cast to float16), and treats ONNX Runtime's
// "requires f16" run error as a WebGPU failure the worker retries on the CPU.

import assert from "node:assert/strict";

const F16_ERROR = "failed to call OrtRun(). ERROR_CODE: 1, ERROR_MESSAGE: Non-zero status code returned while running Cast node. "
  + "Name:'cast_in_inputs_embeds' Status Message: shader_helper.cc:401 GenerateSourceCode Program Cast requires f16 but the device does not support it.";

let caseId = 0;
// A fresh host module (its WebGPU probe is cached) behind a mocked adapter.
async function hostWith(features) {
  const adapter = features ? { info: { vendor: "test" }, features: new Set(features) } : null;
  Object.defineProperty(globalThis, "navigator", {
    value: { gpu: { requestAdapter: async () => adapter } },
    configurable: true,
    writable: true,
  });
  caseId += 1;
  return import(`../engine/web/host.mjs?case=${caseId}`);
}

{
  const host = await hostWith([]);
  assert.equal(await host.webgpuHasShaderF16(), false, "no shader-f16 reported");
  const runtime = { webgpu: true, shaderF16: false, readbackMs: 2, slowReadbackMs: null };
  assert.equal(host.transcriberDevice("auto", runtime), "cpu", "auto falls back to the CPU without shader-f16");
  assert.equal(host.transcriberDevice("webgpu", runtime), "webgpu", "an explicit WebGPU request is kept");
  assert.equal(host.isWebgpuRunFailure(new Error(F16_ERROR)), true, "the f16 Cast error retries on the CPU");
}

{
  const host = await hostWith(["shader-f16"]);
  assert.equal(await host.webgpuHasShaderF16(), true, "shader-f16 reported");
  const runtime = { webgpu: true, shaderF16: true, readbackMs: 2, slowReadbackMs: null };
  assert.equal(host.transcriberDevice("auto", runtime), "auto", "auto stays on WebGPU with shader-f16");
}

{
  const host = await hostWith(null);
  assert.equal(await host.webgpuHasShaderF16(), false, "no adapter, no shader-f16");
  assert.equal(host.isWebgpuRunFailure(new Error(F16_ERROR)), false, "no WebGPU run to fall back from");
}

console.log("web host shader-f16 checks passed");
