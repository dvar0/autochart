// Canvas creation shared by the highway renderers, which run both on the page
// and in the video export worker (OffscreenCanvas only there).
export function createCanvas(width = 300, height = 150) {
  if (typeof document !== "undefined") {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    return canvas;
  }
  return new OffscreenCanvas(width, height);
}
