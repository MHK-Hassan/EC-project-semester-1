// Run with:  node acceptance-tests.js
// Your checklist circuits, built headlessly and compared with hand calculations.
const fs = require('fs');
const vm = require('vm');
const sandbox = { window: {}, console };
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(__dirname + '/solver.js', 'utf8'), sandbox);
const Solver = sandbox.window.CircuitSolver;

const sidesOf = (c) => (c.type === 'ground' || c.type === 'junction') ? ['a'] : c.type === 'opamp' ? ['a', 'b', 'c'] : ['a', 'b'];
function build(parts, wires) {
  const state = { components: [], wires: [], nextId: 1 };
  parts.forEach((p, i) => state.components.push({ rotation: 0, closed: true, controlId: null, x: i * 500, y: 0, ...p }));
  wires.forEach(([from, to], i) => state.wires.push({ id: `w${i + 1}`, from, to }));
  const pos = {};
  // Seeded pseudo-random spread over a huge area so terminals never land near each other or near a wire.
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  state.components.forEach((c) => sidesOf(c).forEach((s) => {
    pos[`${c.id}:${s}`] = { x: rnd() * 1e6, y: rnd() * 1e6 };
  }));
  return {
    state,
    ctx: {
      state,
      componentById: (id) => state.components.find((c) => c.id === id),
      terminalId: (c, s) => `${c.id}:${s}`,
      terminalSides: sidesOf,
      realComponents: () => state.components.filter((c) => c.type !== 'junction'),
      getTerminalPosition: (id) => pos[id] || null
    }
  };
}

let failures = 0;
function check(name, actual, expected, tol = 1e-6) {
  const ok = Number.isFinite(actual) && Math.abs(actual - expected) <= tol * Math.abs(expected) + 1e-12;
  if (!ok) failures++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}: got ${actual}, expected ${expected}`);
}
function expectError(name, parts, wires, pattern) {
  let msg = '';
  let result = null;
  try { result = Solver.simulateCircuit(build(parts, wires).ctx); } catch (e) { msg = e.message; }
  const ok = pattern.test(msg) && !/NaN|undefined|TypeError/.test(msg);
  if (!ok) failures++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}: ${msg ? `"${msg}"` : 'NO ERROR, solved instead'}`);
  return result;
}
const nodeV = (r, m) => r.nodeRows.find((n) => n.members.includes(m)).voltage;
const cur = (r, id) => r.branchRows.find((b) => b.id === id).current;
const R = (id, v) => ({ id, type: 'resistor', label: id, value: v });
const V = (id, v) => ({ id, type: 'battery', label: id, value: v });
const G = { id: 'G', type: 'ground', label: 'GND' };

console.log('\n1) Series-parallel: 12 V -> 1k -> (1k || 1k)');
{
  const r = Solver.simulateCircuit(build([V('V1', 12), R('R1', 1000), R('R2', 1000), R('R3', 1000), G],
    [['V1:b', 'R1:a'], ['R1:b', 'R2:a'], ['R1:b', 'R3:a'], ['R2:b', 'V1:a'], ['R3:b', 'V1:a'], ['V1:a', 'G:a']]).ctx);
  check('I(R1) = 8 mA', cur(r, 'R1'), 8e-3);
  check('I(R2) = 4 mA', cur(r, 'R2'), 4e-3);
  check('I(R3) = 4 mA', cur(r, 'R3'), 4e-3);
  check('V across the pair = 4 V', nodeV(r, 'R2.a'), 4);
  check('Req = 1.5 kOhm', r.equivalentResistance, 1500);
}

console.log('\n2) Two sources: 10 V -1k- A -1k- 15 V, 1k from A to ground');
{
  const r = Solver.simulateCircuit(build([V('V1', 10), V('V2', 15), R('R1', 1000), R('R2', 1000), R('R3', 1000), G],
    [['V1:b', 'R1:a'], ['R1:b', 'R2:a'], ['R2:b', 'V2:b'], ['R1:b', 'R3:a'], ['R3:b', 'G:a'], ['V1:a', 'G:a'], ['V2:a', 'G:a']]).ctx);
  check('V(A) = 25/3 = 8.333 V', nodeV(r, 'R3.a'), 25 / 3);
  check('|I(R1)| = 1.667 mA', Math.abs(cur(r, 'R1')), 5 / 3 * 1e-3);
  check('|I(R2)| = 6.667 mA', Math.abs(cur(r, 'R2')), 20 / 3 * 1e-3);
  check('I(R3) = 8.333 mA', cur(r, 'R3'), 25 / 3 * 1e-3);
}

console.log('\n3) Bridge: 12 V; 1k/2k left, 2k/1k right, 1k across');
{
  const r = Solver.simulateCircuit(build([V('V1', 12), R('R1', 1000), R('R2', 2000), R('R3', 2000), R('R4', 1000), R('RB', 1000), G],
    [['V1:b', 'R1:a'], ['V1:b', 'R3:a'], ['R1:b', 'R2:a'], ['R3:b', 'R4:a'], ['R2:b', 'V1:a'], ['R4:b', 'V1:a'],
     ['R1:b', 'RB:a'], ['R3:b', 'RB:b'], ['V1:a', 'G:a']]).ctx);
  check('V(left mid) = 6.857 V', nodeV(r, 'R2.a'), 48 / 7);
  check('V(right mid) = 5.143 V', nodeV(r, 'R4.a'), 36 / 7);
  check('I(bridge) = 1.714 mA', cur(r, 'RB'), 12 / 7 * 1e-3);
  check('I(total) = 8.571 mA', Math.abs(cur(r, 'V1')), 60 / 7 * 1e-3);
}

console.log('\n4) Error handling');
{
  const base = (extra = []) => [V('V1', 12), R('R1', 1000), R('R2', 1000), ...extra];
  expectError('no ground', base(), [['V1:b', 'R1:a'], ['R1:b', 'R2:a'], ['R2:b', 'V1:a']], /Ground/);
  expectError('shorted source (wire across V1)', base([G]), [['V1:b', 'V1:a'], ['V1:a', 'G:a'], ['V1:b', 'R1:a'], ['R1:b', 'R2:a'], ['R2:b', 'V1:a']], /short/i);
  expectError('two ideal sources fighting in parallel', [V('V1', 12), V('V2', 5), R('R1', 1000), G],
    [['V1:b', 'V2:b'], ['V1:a', 'V2:a'], ['V1:b', 'R1:a'], ['R1:b', 'V1:a'], ['V1:a', 'G:a']], /Conflicting|loop/i);
}

console.log('\n5) Edit and delete');
{
  const wires = [['V1:b', 'R1:a'], ['R1:b', 'R2:a'], ['R2:b', 'V1:a'], ['V1:a', 'G:a']];
  const r = Solver.simulateCircuit(build([V('V1', 12), R('R1', 1000), R('R2', 2000), G], wires).ctx);
  check('R2 edited to 2k: I = 4 mA', cur(r, 'R1'), 4e-3);
  check('midpoint = 8 V', nodeV(r, 'R1.b'), 8);
  // Floating parts are allowed: the closed part of the circuit still runs and the floating part carries 0 A.
  const fl = Solver.simulateCircuit(build([V('V1', 12), R('R1', 1000), R('R2', 1000), G],
    [['V1:b', 'R1:a'], ['R1:b', 'R2:a'], ['V1:a', 'G:a']]).ctx);
  check('dangling R2 end: runs, I(R1) = 0', cur(fl, 'R1'), 0, 1e-9);
  check('dangling R2 end: I(R2) = 0', cur(fl, 'R2'), 0, 1e-9);
  const part = Solver.simulateCircuit(build([V('V1', 12), R('R1', 1000), R('R2', 2000), R('R3', 5000), G],
    [['V1:b', 'R1:a'], ['R1:b', 'R2:a'], ['R2:b', 'V1:a'], ['V1:a', 'G:a']]).ctx);
  check('fully floating R3 ignored: I(R1) = 4 mA', cur(part, 'R1'), 4e-3);
  check('fully floating R3 carries 0 A', cur(part, 'R3'), 0, 1e-9);
}


// ------------------------------------------------------------------ op-amp circuits with loops
const U = (id, A = 1e9, extra = {}) => ({ id, type: 'opamp', label: id, value: A, ...extra });
const run = (parts, wires) => { const b = build(parts, wires); return { r: Solver.simulateCircuit(b.ctx), b }; };
const sat = (r, id) => r.branchRows.find((x) => x.id === id).saturated;
function checkSat(name, actual, expected) {
  const ok = actual === expected;
  if (!ok) failures++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}: got ${actual}, expected ${expected}`);
}
function checkKcl(name, b, r) {
  const wc = Solver.computeWireCurrents(b.ctx, r.branchRows);
  const ok = wc && [...wc.values()].every(Number.isFinite);
  if (!ok) failures++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}: wire currents computed`);
}

console.log('\n6) Op-amps in feedback loops (ideal, then A = 1e5)');
for (const A of [1e9, 1e5]) {
  const tol = A >= 1e9 ? 1e-9 : 2e-3;
  console.log(`  -- gain ${A >= 1e9 ? 'ideal' : A}`);
  {
    // 6a cascade of two inverting stages: -10 then -3
    const { r, b } = run([V('VIN', 0.2), R('R1', 1000), R('RF1', 10000), R('R2', 2000), R('RF2', 6000), U('U1', A), U('U2', A), G],
      [['VIN:b', 'R1:a'], ['R1:b', 'U1:a'], ['RF1:a', 'U1:a'], ['RF1:b', 'U1:b'], ['U1:c', 'G:a'],
       ['U1:b', 'R2:a'], ['R2:b', 'U2:a'], ['RF2:a', 'U2:a'], ['RF2:b', 'U2:b'], ['U2:c', 'G:a'], ['VIN:a', 'G:a']]);
    check('6a cascade: Vout1 = -2 V', nodeV(r, 'U1.out'), -2, tol);
    check('6a cascade: Vout2 = +6 V', nodeV(r, 'U2.out'), 6, tol);
    checkKcl('6a', b, r);
  }
  {
    // 6b difference amplifier, gain R2/R1 = 10
    const { r } = run([V('V1', 1.5), V('V2', 1.2), R('R1', 1000), R('R2', 10000), R('R3', 1000), R('R4', 10000), U('U1', A), G],
      [['V1:b', 'R1:a'], ['R1:b', 'U1:a'], ['R2:a', 'U1:a'], ['R2:b', 'U1:b'], ['V2:b', 'R3:a'], ['R3:b', 'U1:c'],
       ['R4:a', 'U1:c'], ['R4:b', 'G:a'], ['V1:a', 'G:a'], ['V2:a', 'G:a']]);
    check('6b difference amp: Vout = 10 (1.2 - 1.5) = -3 V', nodeV(r, 'U1.out'), -3, tol);
  }
  {
    // 6c instrumentation amplifier, gain 1 + 2R/Rg = 11, output stage inverts (Vo2 - Vo1)
    const { r, b } = run([V('V1', 2.1), V('V2', 2.0), R('RA', 10000), R('RB', 10000), R('RG', 2000),
      R('R5', 10000), R('R6', 10000), R('R7', 10000), R('R8', 10000), U('U1', A), U('U2', A), U('U3', A), G],
      [['V1:b', 'U1:c'], ['V2:b', 'U2:c'], ['RA:a', 'U1:a'], ['RA:b', 'U1:b'], ['RB:a', 'U2:a'], ['RB:b', 'U2:b'], ['RG:a', 'U1:a'], ['RG:b', 'U2:a'],
       ['U1:b', 'R5:a'], ['R5:b', 'U3:a'], ['R6:a', 'U3:a'], ['R6:b', 'U3:b'], ['U2:b', 'R7:a'], ['R7:b', 'U3:c'], ['R8:a', 'U3:c'], ['R8:b', 'G:a'],
       ['V1:a', 'G:a'], ['V2:a', 'G:a']]);
    check('6c in-amp: Vout = -11 (V1 - V2) = -1.1 V', nodeV(r, 'U3.out'), -1.1, tol);
    check('6c in-amp: Vo1 - Vo2 = 1.1 V...x(R5 stage) -> Vo2 - Vo1 = -1.1 V', nodeV(r, 'U2.out') - nodeV(r, 'U1.out'), -1.1, tol);
    checkKcl('6c', b, r);
  }
  {
    // 6d loop that goes through two op-amps: U1 sees Vin on (-), +input comes from U2's output (U2 = unity inverter)
    const { r, b } = run([V('VIN', 3), R('RA', 10000), R('RB', 10000), U('U1', A), U('U2', 1e9), G],
      [['VIN:b', 'U1:a'], ['U1:b', 'RA:a'], ['RA:b', 'U2:a'], ['RB:a', 'U2:a'], ['RB:b', 'U2:b'], ['U2:c', 'G:a'], ['U2:b', 'U1:c'], ['VIN:a', 'G:a']]);
    check('6d two-amp loop: Vout1 = -A Vin/(1+A)', nodeV(r, 'U1.out'), -3 * A / (1 + A), 1e-9);
    check('6d two-amp loop: Vout2 = +A Vin/(1+A)', nodeV(r, 'U2.out'), 3 * A / (1 + A), 1e-9);
    checkKcl('6d', b, r);
  }
}

console.log('\n7) Supply rails (+Vcc / -Vcc)');
{
  const inverting = (vin, extra, A = 1e9) => run([V('VIN', vin), R('RIN', 1000), R('RF', 10000), R('RL', 2000), U('U1', A, extra), G],
    [['VIN:b', 'RIN:a'], ['RIN:b', 'U1:a'], ['RF:a', 'U1:a'], ['RF:b', 'U1:b'], ['U1:c', 'G:a'], ['VIN:a', 'G:a'], ['RL:a', 'U1:b'], ['RL:b', 'G:a']]);
  let t = inverting(1, { vccPos: 15, vccNeg: -15 });
  check('inside rails: Vout = -10 V', nodeV(t.r, 'U1.out'), -10);
  checkSat('inside rails: not saturated', sat(t.r, 'U1'), null);
  t = inverting(2, { vccPos: 15, vccNeg: -15 });
  check('Vin = 2 V would be -20 V: clipped to -15 V', nodeV(t.r, 'U1.out'), -15);
  checkSat('negative rail flagged', sat(t.r, 'U1'), 'lo');
  check('V(in-) leaves virtual ground: 5/11 V', nodeV(t.r, 'U1.in\u2212'), 5 / 11);
  check('output current = Vout/RL + (Vout - V-)/Rf', cur(t.r, 'U1'), -15 / 2000 + (-15 - 5 / 11) / 10000);
  checkKcl('wire currents under saturation', t.b, t.r);
  t = inverting(-1, { vccPos: 5, vccNeg: -12 });
  check('asymmetric rails: +10 V clipped to +5 V', nodeV(t.r, 'U1.out'), 5);
  checkSat('positive rail flagged', sat(t.r, 'U1'), 'hi');
  check('V(in-) = -5/11 V', nodeV(t.r, 'U1.in\u2212'), -5 / 11);
  t = inverting(2, { vccPos: 25, vccNeg: -25 });
  check('raising the rails to +/-25 V releases it: -20 V', nodeV(t.r, 'U1.out'), -20);
  checkSat('no longer saturated', sat(t.r, 'U1'), null);
  t = inverting(2, { vccPos: 15, vccNeg: -15 }, 1e5);
  check('finite gain 1e5 also clips: -15 V', nodeV(t.r, 'U1.out'), -15);
  t = inverting(2, {}, 1e9);
  check('no rails given = unlimited (old behaviour): -20 V', nodeV(t.r, 'U1.out'), -20);

  // Single supply 0 .. +5 V follower
  const follower = (vin) => run([V('VIN', vin), R('RL', 1000), U('U1', 1e9, { vccPos: 5, vccNeg: 0 }), G],
    [['VIN:b', 'U1:c'], ['VIN:a', 'G:a'], ['U1:a', 'U1:b'], ['RL:a', 'U1:b'], ['RL:b', 'G:a']]);
  check('single supply follower, 3.3 V in -> 3.3 V', nodeV(follower(3.3).r, 'U1.out'), 3.3);
  check('single supply follower, 7 V in -> clipped to 5 V', nodeV(follower(7).r, 'U1.out'), 5);
  check('single supply follower, -1 V in -> clipped to 0 V', nodeV(follower(-1).r, 'U1.out'), 0, 1e-6);

  // Non-inverting, gain 5, 4 V in -> 20 V, clipped
  const ni = run([V('VIN', 4), R('RG', 1000), R('RF', 4000), U('U1', 1e9, { vccPos: 15, vccNeg: -15 }), G],
    [['VIN:b', 'U1:c'], ['VIN:a', 'G:a'], ['RG:a', 'U1:a'], ['RG:b', 'G:a'], ['RF:a', 'U1:a'], ['RF:b', 'U1:b']]);
  check('non-inverting, 4 V x5 clipped to 15 V', nodeV(ni.r, 'U1.out'), 15);
  check('V(in-) = 15/5 = 3 V', nodeV(ni.r, 'U1.in\u2212'), 3);

  // Cascade: first stage fine (-12 V), second stage would be +36 V and clips at +15 V
  const casc = (vin) => run([V('VIN', vin), R('R1', 1000), R('RF1', 10000), R('R2', 2000), R('RF2', 6000),
    U('U1', 1e9, { vccPos: 15, vccNeg: -15 }), U('U2', 1e9, { vccPos: 15, vccNeg: -15 }), G],
    [['VIN:b', 'R1:a'], ['R1:b', 'U1:a'], ['RF1:a', 'U1:a'], ['RF1:b', 'U1:b'], ['U1:c', 'G:a'],
     ['U1:b', 'R2:a'], ['R2:b', 'U2:a'], ['RF2:a', 'U2:a'], ['RF2:b', 'U2:b'], ['U2:c', 'G:a'], ['VIN:a', 'G:a']]);
  let c = casc(1.2);
  check('cascade 1.2 V: stage 1 = -12 V', nodeV(c.r, 'U1.out'), -12);
  check('cascade 1.2 V: stage 2 clipped to +15 V', nodeV(c.r, 'U2.out'), 15);
  checkSat('stage 1 free', sat(c.r, 'U1'), null);
  checkSat('stage 2 at +Vcc', sat(c.r, 'U2'), 'hi');
  c = casc(2);
  check('cascade 2 V: stage 1 clipped to -15 V', nodeV(c.r, 'U1.out'), -15);
  check('cascade 2 V: stage 2 = +45 V clipped to +15 V', nodeV(c.r, 'U2.out'), 15);
  c = casc(0.2);
  check('cascade 0.2 V: no clipping, +6 V', nodeV(c.r, 'U2.out'), 6);

  expectError('+Vcc below -Vcc is rejected', [V('VIN', 1), R('RIN', 1000), R('RF', 10000), U('U1', 1e9, { vccPos: -5, vccNeg: 5 }), G],
    [['VIN:b', 'RIN:a'], ['RIN:b', 'U1:a'], ['RF:a', 'U1:a'], ['RF:b', 'U1:b'], ['U1:c', 'G:a'], ['VIN:a', 'G:a']], /Vcc/);
}

console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed');
process.exit(failures ? 1 : 0);
