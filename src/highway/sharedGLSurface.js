// Shared WebGL2 canvas for the compare view's fret-board lanes.
// Owns the context, backing size, context loss/restore and compiled programs;
// each lane draws into its own viewport and scissor rect.

export const GL_CONTEXT_ATTRS = {
  alpha: true,
  premultipliedAlpha: true,
  antialias: true,
  depth: false,
  stencil: false,
  preserveDrawingBuffer: false,
};

// Device-pixel rect for a lane element relative to the shared canvas, with
// bottom-left GL origin and sizing that matches HighwayCore.resize.
export function computeLaneRect(canvasRect, slotRect, backingHeight, dpr) {
  const cssWidth = Math.max(1, Math.round(slotRect.width));
  const cssHeight = Math.max(1, Math.round(slotRect.height));
  const width = Math.round(cssWidth * dpr);
  const height = Math.round(cssHeight * dpr);
  const x = Math.round((slotRect.left - canvasRect.left) * dpr);
  const top = Math.round((slotRect.top - canvasRect.top) * dpr);
  const y = backingHeight - top - height;
  return { x, y, width, height, cssWidth, cssHeight };
}

export class SharedGLSurface {
  constructor(canvas) {
    this.canvas = canvas;
    this.gl = canvas.getContext("webgl2", GL_CONTEXT_ATTRS);
    if (!this.gl) throw new Error("WebGL2 unavailable");
    this.lost = false;
    this.dpr = 1;
    this.cssWidth = 0;
    this.cssHeight = 0;
    this._rect = null;
    this._lanes = new Set();
    this._programs = new Map();
    this.onRestored = null;

    this._onLost = (event) => {
      event.preventDefault();
      this.lost = true;
      for (const lane of this._lanes) lane._handleContextLost();
    };
    this._onRestored = () => {
      this.lost = false;
      this._programs.clear();
      this.cssWidth = 0;
      this.resize();
      for (const lane of this._lanes) lane._handleContextRestored();
      this.onRestored?.();
    };
    canvas.addEventListener("webglcontextlost", this._onLost);
    canvas.addEventListener("webglcontextrestored", this._onRestored);
    this.resize();
  }

  register(lane) {
    this._lanes.add(lane);
  }

  unregister(lane) {
    this._lanes.delete(lane);
  }

  program(key, compile) {
    let prog = this._programs.get(key);
    if (!prog) {
      prog = compile(this.gl);
      this._programs.set(key, prog);
    }
    return prog;
  }

  resize() {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const rect = this.canvas.getBoundingClientRect();
    this._rect = rect;
    const w = Math.max(1, Math.round(rect.width));
    const h = Math.max(1, Math.round(rect.height));
    if (w === this.cssWidth && h === this.cssHeight && dpr === this.dpr) return;
    this.cssWidth = w;
    this.cssHeight = h;
    this.dpr = dpr;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
  }

  laneRect(element) {
    const canvasRect = this._rect || this.canvas.getBoundingClientRect();
    return computeLaneRect(canvasRect, element.getBoundingClientRect(), this.canvas.height, this.dpr);
  }

  beginFrame() {
    if (this.lost) return false;
    const gl = this.gl;
    gl.disable(gl.SCISSOR_TEST);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    return true;
  }

  dispose(releaseContext = false) {
    this.canvas.removeEventListener("webglcontextlost", this._onLost);
    this.canvas.removeEventListener("webglcontextrestored", this._onRestored);
    this._lanes.clear();
    if (!this.lost) {
      for (const prog of this._programs.values()) this.gl.deleteProgram(prog.program);
    }
    this._programs.clear();
    if (releaseContext && !this.lost) {
      this.gl.getExtension("WEBGL_lose_context")?.loseContext();
    }
    this.lost = true;
  }
}
