'use strict';

/**
 * @fileoverview Core Simplicity: nine combinators, their types, the denotation,
 * and the Bit Machine naive translation from Russell O'Connor's technical report
 * (Blockstream, 13 February 2024 draft, §3.2 and §3.5).
 * This is not the Fabric language and it is not Liquid consensus.
 */

const crypto = require('crypto');

/** Local cell cap. A term whose bound plus its input and output sizes exceeds this is refused. */
const CELL_CAP = 65536;

const COMBINATORS = new Set([
  'iden', 'comp', 'unit', 'injl', 'injr', 'case', 'pair', 'take', 'drop'
]);

/**
 * @param {*} raw
 * @returns {{ t: string, l: (Object|undefined), r: (Object|undefined) }}
 */
function parseType (raw) {
  if (raw === 1 || raw === '1' || (raw && raw.t === '1')) return { t: '1' };
  if (Array.isArray(raw) && raw.length === 3 && (raw[0] === '+' || raw[0] === '*')) {
    return { t: raw[0], l: parseType(raw[1]), r: parseType(raw[2]) };
  }
  if (raw && typeof raw === 'object') {
    if (raw['+']) return { t: '+', l: parseType(raw['+'][0]), r: parseType(raw['+'][1]) };
    if (raw['*']) return { t: '*', l: parseType(raw['*'][0]), r: parseType(raw['*'][1]) };
    if (raw.t === '+' || raw.t === '*') return { t: raw.t, l: parseType(raw.l), r: parseType(raw.r) };
  }
  throw new Error('simplicity: bad type');
}

/**
 * @param {Object} type
 * @returns {string}
 */
function typeKey (type) {
  if (!type || type.t === '1') return '1';
  return type.t + '(' + typeKey(type.l) + ',' + typeKey(type.r) + ')';
}

/**
 * @param {Object} a
 * @param {Object} b
 * @returns {boolean}
 */
function sameType (a, b) {
  return typeKey(a) === typeKey(b);
}

/**
 * @param {Object} type
 * @returns {number}
 */
function bitSize (type) {
  if (type.t === '1') return 0;
  if (type.t === '*') return bitSize(type.l) + bitSize(type.r);
  return 1 + Math.max(bitSize(type.l), bitSize(type.r));
}

/**
 * @param {Object} left
 * @param {Object} right
 * @returns {number}
 */
function padL (left, right) {
  return Math.max(bitSize(left), bitSize(right)) - bitSize(left);
}

/**
 * @param {Object} left
 * @param {Object} right
 * @returns {number}
 */
function padR (left, right) {
  return Math.max(bitSize(left), bitSize(right)) - bitSize(right);
}

/**
 * Type-check a term. Returns the arrow and a canonical term.
 * @param {Object} term
 * @returns {{ ok: boolean, error: (string|undefined), input: (Object|undefined), output: (Object|undefined), term: (Object|undefined), canonical: (string|undefined) }}
 */
function check (term) {
  try {
    const arrow = infer(term);
    const canonical = canonicalize(term);
    return {
      ok: true,
      input: arrow.input,
      output: arrow.output,
      term: term,
      canonical: canonical
    };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : 'simplicity: ill-typed' };
  }
}

/**
 * @param {Object} term
 * @returns {{ input: Object, output: Object }}
 */
function infer (term) {
  if (!term || typeof term !== 'object' || !COMBINATORS.has(term.op)) {
    throw new Error(term && term.op === 'jet' ? 'simplicity: jet rejected' : 'simplicity: unknown combinator');
  }
  if (term.op === 'iden') {
    const type = parseType(term.type);
    return { input: type, output: type };
  }
  if (term.op === 'unit') {
    return { input: parseType(term.type), output: { t: '1' } };
  }
  if (term.op === 'comp') {
    const s = infer(term.s);
    const t = infer(term.t);
    if (!sameType(s.output, t.input)) throw new Error('simplicity: comp types do not meet');
    return { input: s.input, output: t.output };
  }
  if (term.op === 'pair') {
    const s = infer(term.s);
    const t = infer(term.t);
    if (!sameType(s.input, t.input)) throw new Error('simplicity: pair inputs differ');
    return { input: s.input, output: { t: '*', l: s.output, r: t.output } };
  }
  if (term.op === 'take' || term.op === 'drop') {
    const pair = parseType(term.type);
    if (pair.t !== '*') throw new Error('simplicity: ' + term.op + ' input must be a product');
    const child = infer(term.term);
    const expected = term.op === 'take' ? pair.l : pair.r;
    if (!sameType(child.input, expected)) throw new Error('simplicity: ' + term.op + ' child input');
    return { input: pair, output: child.output };
  }
  if (term.op === 'injl' || term.op === 'injr') {
    const child = infer(term.term);
    const other = parseType(term.op === 'injl' ? term.right : term.left);
    const output = term.op === 'injl'
      ? { t: '+', l: child.output, r: other }
      : { t: '+', l: other, r: child.output };
    return { input: child.input, output: output };
  }
  const s = infer(term.s);
  const t = infer(term.t);
  if (s.input.t !== '*' || t.input.t !== '*') throw new Error('simplicity: case branches expect a product');
  if (!sameType(s.input.r, t.input.r) || !sameType(s.output, t.output)) {
    throw new Error('simplicity: case branches disagree');
  }
  return {
    input: {
      t: '*',
      l: { t: '+', l: s.input.l, r: t.input.l },
      r: s.input.r
    },
    output: s.output
  };
}

/**
 * @param {Object} term
 * @returns {string}
 */
function canonicalize (term) {
  return JSON.stringify(canonicalTerm(term));
}

/**
 * @param {Object} term
 * @returns {Object}
 */
function canonicalTerm (term) {
  if (term.op === 'iden' || term.op === 'unit') {
    return { op: term.op, type: typeKey(parseType(term.type)) };
  }
  if (term.op === 'comp' || term.op === 'pair') {
    return { op: term.op, s: canonicalTerm(term.s), t: canonicalTerm(term.t) };
  }
  if (term.op === 'take' || term.op === 'drop') {
    return { op: term.op, type: typeKey(parseType(term.type)), term: canonicalTerm(term.term) };
  }
  if (term.op === 'injl') {
    return { op: 'injl', right: typeKey(parseType(term.right)), term: canonicalTerm(term.term) };
  }
  if (term.op === 'injr') {
    return { op: 'injr', left: typeKey(parseType(term.left)), term: canonicalTerm(term.term) };
  }
  return { op: 'case', s: canonicalTerm(term.s), t: canonicalTerm(term.t) };
}

/**
 * Denotation. Unit is null. Sums are <code>{ tag: 'L'|'R', value }</code>.
 * Products are <code>{ pair: [left, right] }</code>.
 * @param {Object} term
 * @param {*} value
 * @returns {*}
 */
function denote (term, value) {
  const arrow = infer(term);
  if (term.op === 'iden') return value;
  if (term.op === 'unit') return null;
  if (term.op === 'comp') return denote(term.t, denote(term.s, value));
  if (term.op === 'pair') return { pair: [denote(term.s, value), denote(term.t, value)] };
  if (term.op === 'take') return denote(term.term, value.pair[0]);
  if (term.op === 'drop') return denote(term.term, value.pair[1]);
  if (term.op === 'injl') return { tag: 'L', value: denote(term.term, value) };
  if (term.op === 'injr') return { tag: 'R', value: denote(term.term, value) };
  const sum = value.pair[0];
  const ctx = value.pair[1];
  if (sum.tag === 'L') return denote(term.s, { pair: [sum.value, ctx] });
  if (sum.tag === 'R') return denote(term.t, { pair: [sum.value, ctx] });
  throw new Error('simplicity: case value is not a sum');
}

/**
 * @param {Object} term
 * @returns {number}
 */
function extraCellsBound (term) {
  infer(term);
  return bound(term);
}

/**
 * @param {Object} term
 * @returns {number}
 */
function bound (term) {
  if (term.op === 'iden' || term.op === 'unit') return 0;
  if (term.op === 'comp') {
    const mid = bitSize(infer(term.s).output);
    return mid + Math.max(bound(term.s), bound(term.t));
  }
  if (term.op === 'pair' || term.op === 'case') return Math.max(bound(term.s), bound(term.t));
  if (term.op === 'injl' || term.op === 'injr' || term.op === 'take' || term.op === 'drop') {
    return bound(term.term);
  }
  throw new Error('simplicity: jet rejected');
}

/**
 * @param {*} value
 * @param {Object} type
 * @returns {Array<(number|null)>}
 */
function encodeValue (value, type) {
  if (type.t === '1') return [];
  if (type.t === '*') {
    if (!value || !Array.isArray(value.pair)) throw new Error('simplicity: expected a pair');
    return encodeValue(value.pair[0], type.l).concat(encodeValue(value.pair[1], type.r));
  }
  if (!value || (value.tag !== 'L' && value.tag !== 'R')) throw new Error('simplicity: expected a sum');
  const pad = value.tag === 'L' ? padL(type.l, type.r) : padR(type.l, type.r);
  const payload = encodeValue(value.value, value.tag === 'L' ? type.l : type.r);
  const cells = [value.tag === 'L' ? 0 : 1];
  for (let i = 0; i < pad; i++) cells.push(null);
  return cells.concat(payload);
}

/**
 * Naive Bit Machine translation (§3.5.3).
 * @param {Object} term
 * @returns {Array<Object>}
 */
function translate (term) {
  const arrow = infer(term);
  if (term.op === 'iden') return [{ i: 'copy', n: bitSize(arrow.input) }];
  if (term.op === 'unit') return [];
  if (term.op === 'comp') {
    const mid = bitSize(infer(term.s).output);
    return [{ i: 'newFrame', n: mid }].concat(translate(term.s), [{ i: 'moveFrame' }], translate(term.t), [{ i: 'dropFrame' }]);
  }
  if (term.op === 'pair') return translate(term.s).concat(translate(term.t));
  if (term.op === 'take') return translate(term.term);
  if (term.op === 'drop') {
    const pair = parseType(term.type);
    return [{ i: 'bump', n: bitSize(pair.l), body: translate(term.term) }];
  }
  if (term.op === 'injl' || term.op === 'injr') {
    const other = parseType(term.op === 'injl' ? term.right : term.left);
    const childOut = infer(term.term).output;
    const pad = term.op === 'injl' ? padL(childOut, other) : padR(other, childOut);
    return [{ i: 'write', b: term.op === 'injl' ? 0 : 1 }, { i: 'skip', n: pad }].concat(translate(term.term));
  }
  const left = infer(term.s).input.l;
  const right = infer(term.t).input.l;
  return [{
    i: 'choice',
    left: [{ i: 'bump', n: 1 + padL(left, right), body: translate(term.s) }],
    right: [{ i: 'bump', n: 1 + padR(left, right), body: translate(term.t) }]
  }];
}

/**
 * @param {Object} term
 * @param {*} value
 * @returns {{ ok: boolean, error: (string|undefined), cells: (Array|undefined), value: *, crashed: (boolean|undefined), commitment: (string|undefined) }}
 */
function run (term, value) {
  let arrow;
  try {
    arrow = infer(term);
  } catch (err) {
    return { ok: false, error: err.message };
  }
  const extra = bound(term);
  const size = extra + bitSize(arrow.input) + bitSize(arrow.output);
  if (size > CELL_CAP) return { ok: false, error: 'simplicity: cell cap exceeded' };
  let denoted;
  let inputCells;
  try {
    denoted = denote(term, value);
    inputCells = encodeValue(value, arrow.input);
  } catch (err) {
    return { ok: false, error: err.message };
  }
  const expected = encodeValue(denoted, arrow.output);
  const state = {
    read: [{ cells: inputCells, cursor: 0 }],
    write: [{ cells: blank(bitSize(arrow.output)), cursor: 0 }],
    halted: false,
    crashed: false
  };
  try {
    runList(translate(term), state);
  } catch (err) {
    return { ok: false, error: err.message, crashed: true, value: denoted };
  }
  const written = state.write[state.write.length - 1];
  if (!cellsEqual(written.cells, expected)) {
    return { ok: false, error: 'simplicity: bit machine disagrees with the denotation', cells: written.cells, value: denoted };
  }
  return {
    ok: true,
    cells: written.cells,
    value: denoted,
    crashed: false,
    commitment: crypto.createHash('sha256').update(Buffer.from(JSON.stringify(written.cells))).digest('hex')
  };
}

/**
 * @param {number} n
 * @returns {Array<null>}
 */
function blank (n) {
  const cells = [];
  for (let i = 0; i < n; i++) cells.push(null);
  return cells;
}

/**
 * @param {Array} a
 * @param {Array} b
 * @returns {boolean}
 */
function cellsEqual (a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * @param {Array<Object>} list
 * @param {Object} state
 */
function runList (list, state) {
  for (let i = 0; i < list.length; i++) runOne(list[i], state);
}

/**
 * @param {Object} instr
 * @param {Object} state
 */
function runOne (instr, state) {
  if (state.halted) return;
  if (instr.i === 'bump') {
    active(state.read).cursor += instr.n;
    if (active(state.read).cursor > active(state.read).cells.length) throw new Error('simplicity: read cursor');
    runList(instr.body, state);
    active(state.read).cursor -= instr.n;
    return;
  }
  if (instr.i === 'choice') {
    const frame = active(state.read);
    if (frame.cursor >= frame.cells.length) throw new Error('simplicity: choice at end of frame');
    const bit = frame.cells[frame.cursor];
    if (bit !== 0 && bit !== 1) throw new Error('simplicity: choice on an undefined bit');
    runList(bit === 0 ? instr.left : instr.right, state);
    return;
  }
  if (instr.i === 'newFrame') {
    state.write.push({ cells: blank(instr.n), cursor: 0 });
    return;
  }
  if (instr.i === 'moveFrame') {
    const frame = state.write.pop();
    if (!frame || frame.cursor !== frame.cells.length) throw new Error('simplicity: moveFrame');
    frame.cursor = 0;
    state.read.push(frame);
    return;
  }
  if (instr.i === 'dropFrame') {
    if (state.read.length < 2) throw new Error('simplicity: dropFrame');
    state.read.pop();
    return;
  }
  if (instr.i === 'write') {
    const frame = active(state.write);
    if (frame.cursor >= frame.cells.length) throw new Error('simplicity: write past end');
    frame.cells[frame.cursor] = instr.b;
    frame.cursor += 1;
    return;
  }
  if (instr.i === 'skip' || instr.i === 'copy') {
    const frame = active(state.write);
    if (frame.cursor + instr.n > frame.cells.length) throw new Error('simplicity: ' + instr.i);
    if (instr.i === 'copy') {
      const read = active(state.read);
      if (read.cursor + instr.n > read.cells.length) throw new Error('simplicity: copy past read frame');
      for (let i = 0; i < instr.n; i++) frame.cells[frame.cursor + i] = read.cells[read.cursor + i];
    }
    frame.cursor += instr.n;
    return;
  }
  if (instr.i === 'abort') {
    state.halted = true;
    return;
  }
  throw new Error('simplicity: illegal instruction');
}

/**
 * @param {Array<Object>} stack
 * @returns {Object}
 */
function active (stack) {
  if (!stack.length) throw new Error('simplicity: empty frame stack');
  return stack[stack.length - 1];
}

module.exports = {
  CELL_CAP,
  parseType,
  typeKey,
  bitSize,
  check,
  infer,
  denote,
  encodeValue,
  translate,
  extraCellsBound,
  canonicalize,
  run
};
