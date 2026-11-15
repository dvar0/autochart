// ONNX graph (opset 17): k_out = past_k[:, rows], v_out likewise (Gather on
// axis 1), for self-attention caches laid out [layers, batch, heads, length,
// head_dim]: keeps the batch rows `rows` of a cache that stays on the GPU.
// Made with onnx.helper (two Gather nodes, no weights).
const KV_CACHE_GATHER_ONNX_BASE64 =
  "CAgSCWF1dG9jaGFydDqhAwo0CgZwYXN0X2sKBHJvd3MSBWtfb3V0GghnYXRoZXJfayIGR2F0aGVyKgsKBGF4aXMYAaABAgo0" +
  "CgZwYXN0X3YKBHJvd3MSBXZfb3V0GghnYXRoZXJfdiIGR2F0aGVyKgsKBGF4aXMYAaABAhIPa3ZfY2FjaGVfZ2F0aGVyWkIK" +
  "BnBhc3RfaxI4CjYIARIyCggSBmxheWVycwoHEgViYXRjaAoHEgVoZWFkcwoIEgZsZW5ndGgKChIIaGVhZF9kaW1aQgoGcGFz" +
  "dF92EjgKNggBEjIKCBIGbGF5ZXJzCgcSBWJhdGNoCgcSBWhlYWRzCggSBmxlbmd0aAoKEghoZWFkX2RpbVoWCgRyb3dzEg4K" +
  "DAgHEggKBhIEa2VwdGJACgVrX291dBI3CjUIARIxCggSBmxheWVycwoGEgRrZXB0CgcSBWhlYWRzCggSBmxlbmd0aAoKEgho" +
  "ZWFkX2RpbWJACgV2X291dBI3CjUIARIxCggSBmxheWVycwoGEgRrZXB0CgcSBWhlYWRzCggSBmxlbmd0aAoKEghoZWFkX2Rp" +
  "bUIECgAQEQ==";

export function kvCacheGatherGraph() {
  return Uint8Array.from(atob(KV_CACHE_GATHER_ONNX_BASE64), (c) => c.charCodeAt(0));
}
