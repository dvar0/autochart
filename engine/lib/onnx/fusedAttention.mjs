// Rewrites a graph's exported attention (ONNX bytes) into ONNX Runtime's
// fused MultiHeadAttention, for CPU sessions. PyTorch exports attention as
//   MatMul(scaled q, keys transposed) -> Softmax -> MatMul(., v)
// with q and v [batch, heads, length, head_dim] (see matchAttention for the
// two forms); on the CPU the scores and the softmax run as separate passes
// over a [length, length] matrix per head, which is most of the time on long
// inputs. The rewrite folds heads into the batch ([batch * heads, length,
// head_dim]) and runs one MultiHeadAttention head on each, with its default
// 1 / sqrt(head_dim) scale, then restores the shape. Outputs match up to float
// rounding (the sums run in another order).
//
// CPU sessions use it. On WebGPU the exported graph was faster, so only the
// browser's stem student runs it there, for its smaller memory use.
// Returns null when the graph has no such attention.

import {
  readFields, parseNode, attribute, intAttr, intsAttr, constantValue, parseTensor, int64Initializer, valueInfoName, added, onnxOpset, text, Message,
  MODEL_OPSET, MODEL_GRAPH, OPSET_DOMAIN, OPSET_VERSION, GRAPH_NODE, GRAPH_INITIALIZER, GRAPH_OUTPUT, GRAPH_VALUE_INFO,
} from "./onnxProto.mjs";

const MS_DOMAIN = "com.microsoft";
const ATTR_TENSOR = 5;

// A Constant's float value when it holds exactly one.
function constantFloat(node) {
  if (!node || node.op !== "Constant") return null;
  const fields = attribute(node, "value");
  const t = fields && fields.find((f) => f.no === ATTR_TENSOR);
  const tensor = t ? parseTensor(t.value) : null;
  return tensor && tensor.data && tensor.data.length === 1 ? tensor.data[0] : null;
}

// One attention block ending at Softmax `sm`, or null:
//   Mul(q, s) x Mul(Transpose(k, 0132), s)
// with s = Sqrt(Cast?(Div(1, Sqrt(Cast?(Slice(Shape(q), -1)))))) (one Sqrt
// node a side), so the scale is 1 / sqrt(head_dim).
function matchAttention(sm, producer, consumers) {
  const only = (name) => {
    const list = consumers.get(name) || [];
    return list.length === 1 ? list[0] : null;
  };
  const skipCast = (name) => {
    const n = producer.get(name);
    return n && n.op === "Cast" ? producer.get(n.inputs[0]) : n;
  };
  const constList = (name) => {
    const n = producer.get(name);
    if (!n || n.op !== "Constant") return null;
    const list = constantValue(n, true);
    if (list) return list;
    const one = constantValue(n);
    return one === null ? null : [one];
  };
  const axis = intAttr(sm, "axis");
  if (axis !== null && axis !== -1 && axis !== 3) return null;
  const mm = producer.get(sm.inputs[0]);
  if (!mm || mm.op !== "MatMul" || only(sm.inputs[0]) !== sm) return null;
  const av = only(sm.outputs[0]);
  if (!av || av.op !== "MatMul" || av.inputs[0] !== sm.outputs[0]) return null;
  if (only(mm.inputs[0]) !== mm || only(mm.inputs[1]) !== mm) return null;
  // Mul(x, s) or Mul(s, x) with s made by `op`.
  const scaled = (name, op) => {
    const mul = producer.get(name);
    if (!mul || mul.op !== "Mul") return null;
    for (const [x, s] of [[mul.inputs[0], mul.inputs[1]], [mul.inputs[1], mul.inputs[0]]]) {
      const by = producer.get(s);
      if (by && by.op === op) return { x, by };
    }
    return null;
  };
  // Shape(q) read from its last axis on.
  const headDimOf = (node, q) => {
    if (!node || node.op !== "Slice") return false;
    const shape = producer.get(node.inputs[0]);
    const start = constList(node.inputs[1]);
    return !!shape && shape.op === "Shape" && shape.inputs[0] === q && !!start && start.join(",") === "-1";
  };
  const transposed = (name, perm) => {
    const tr = producer.get(name);
    if (!tr || tr.op !== "Transpose") return null;
    const p = intsAttr(tr, "perm");
    return p && p.join(",") === perm ? tr : null;
  };

  const sq = scaled(mm.inputs[0], "Sqrt");
  const sk = scaled(mm.inputs[1], "Sqrt");
  if (!sq || !sk || sq.by.inputs[0] !== sk.by.inputs[0]) return null;
  const tr = transposed(sk.x, "0,1,3,2");
  if (!tr || only(sk.x) !== producer.get(mm.inputs[1])) return null;
  const div = skipCast(sq.by.inputs[0]);
  if (!div || div.op !== "Div") return null;
  if (constantFloat(producer.get(div.inputs[0])) !== 1) return null;
  const root = producer.get(div.inputs[1]);
  if (!root || root.op !== "Sqrt" || !headDimOf(skipCast(root.inputs[0]), sq.x)) return null;
  return { av, q: sq.x, k: tr.inputs[0], v: av.inputs[1], out: av.outputs[0] };
}

function rewriteGraph(buf, graphField) {
  const fields = readFields(graphField.value);
  const nodes = fields.filter((f) => f.no === GRAPH_NODE).map((f) => parseNode(graphField.value, f));
  const producer = new Map();
  const consumers = new Map();
  for (const n of nodes) {
    for (const o of n.outputs) producer.set(o, n);
    for (const i of n.inputs) {
      if (!consumers.has(i)) consumers.set(i, []);
      consumers.get(i).push(n);
    }
  }
  const replaced = new Map();
  nodes.filter((n) => n.op === "Softmax").forEach((sm, i) => {
    const m = matchAttention(sm, producer, consumers);
    if (!m) return;
    const p = `/fused_attention/${i}/`;
    const flat = (name, tag) => [
      added("Shape", [name], [p + tag + "_tail"], p + tag + "_tail", { start: 2 }),
      added("Concat", ["/fused_attention/minus_one", p + tag + "_tail"], [p + tag + "_flat_shape"], p + tag + "_flat_shape", { axis: 0 }),
      added("Reshape", [name, p + tag + "_flat_shape"], [p + tag], p + tag),
    ];
    replaced.set(m.av, [
      ...flat(m.q, "q"),
      ...flat(m.k, "k"),
      ...flat(m.v, "v"),
      added("MultiHeadAttention", [p + "q", p + "k", p + "v"], [p + "out"], p + "attention", { num_heads: 1 }, MS_DOMAIN),
      added("Shape", [m.q], [p + "lead"], p + "lead", { end: 3 }),
      added("Shape", [m.v], [p + "width"], p + "width", { start: 3 }),
      added("Concat", [p + "lead", p + "width"], [p + "shape"], p + "shape", { axis: 0 }),
      added("Reshape", [p + "out", p + "shape"], [m.out], p + "restore"),
    ]);
  });
  if (!replaced.size) return null;

  const order = [];
  for (const n of nodes) {
    if (replaced.has(n)) order.push(...replaced.get(n));
    else order.push(n);
  }
  const needed = new Set(fields.filter((f) => f.no === GRAPH_OUTPUT).map((f) => valueInfoName(f.value)));
  const live = new Array(order.length).fill(false);
  for (let i = order.length - 1; i >= 0; i -= 1) {
    if (!order[i].outputs.some((o) => needed.has(o))) continue;
    live[i] = true;
    for (const input of order[i].inputs) needed.add(input);
  }

  const graph = new Message();
  let wroteNodes = false;
  for (const f of fields) {
    if (f.no === GRAPH_NODE) {
      if (!wroteNodes) {
        order.forEach((n, i) => {
          if (!live[i]) return;
          if (n.message) graph.message(GRAPH_NODE, n.message);
          else graph.raw(n.raw);
        });
        wroteNodes = true;
      }
      continue;
    }
    if (f.no === GRAPH_VALUE_INFO) continue;
    graph.raw(graphField.value.subarray(f.start, f.end));
  }
  graph.message(GRAPH_INITIALIZER, int64Initializer("/fused_attention/minus_one", [-1]));
  return graph;
}

export function fusedAttentionGraph(bytes) {
  try {
    const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const fields = readFields(buf);
    // Shape takes start/end from opset 15.
    if (onnxOpset(fields) < 15) return null;
    const graphField = fields.find((f) => f.no === MODEL_GRAPH);
    if (!graphField) return null;
    const graph = rewriteGraph(buf, graphField);
    if (!graph) return null;
    let hasMs = false;
    for (const f of fields) {
      if (f.no !== MODEL_OPSET) continue;
      const domain = readFields(f.value).find((x) => x.no === OPSET_DOMAIN);
      if (domain && text(domain.value) === MS_DOMAIN) hasMs = true;
    }
    const model = new Message();
    for (const f of fields) {
      if (f.no === MODEL_GRAPH) model.message(MODEL_GRAPH, graph);
      else model.raw(buf.subarray(f.start, f.end));
    }
    if (!hasMs) model.message(MODEL_OPSET, new Message().string(OPSET_DOMAIN, MS_DOMAIN).varint(OPSET_VERSION, 1));
    return model.finish();
  } catch {
    return null;
  }
}
