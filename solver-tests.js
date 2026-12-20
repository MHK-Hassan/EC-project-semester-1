// Run with:  node solver-tests.js
// Builds circuits headlessly (no browser) and checks the solver against hand calculations.
const fs = require('fs');
const vm = require('vm');

const sandbox = { window: {}, console };
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(__dirname + '/solver.js', 'utf8'), sandbox);
const Solver = sandbox.window.CircuitSolver;

const sidesOf = (c) => (c.type === 'ground' || c.type === 'junction') ? ['a'] : c.type === 'opamp' ? ['a', 'b', 'c'] : ['a', 'b'];

// Tiny circuit builder. Terminals are wired by id, positions are spread far apart so
// the solver never infers accidental "touching" connections.
function build(parts, wires) {
  const state = { components: [], wires: [], nextId: 1 };
  parts.forEach((p, i) => state.components.push({ rotation: 0, closed: true, controlId: null, x: i * 500, y: 0, ...p }));
  wires.forEach(([from, to], i) => state.wires.push({ id: `w${i + 1}`, from, to }));
  const byId = (id) => state.components.find((c) => c.id === id);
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
      componentById: byId,
      terminalId: (c, s) => `${c.id}:${s}`,
      terminalSides: sidesOf,
      realComponents: () => state.components.filter((c) => c.type !== 'junction'),
      getTerminalPosition: (id) => pos[id] || null
    }
  };
}

let failures = 0;
function check(name, actual, expected, tol = 1e-9) {
  const ok = Math.abs(actual - expected) <= tol * Math.abs(expected) + 1e-15;
  if (!ok) failures++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}: got ${actual}, expected ${expected}`);
}
const nodeV = (res, member) => res.nodeRows.find((n) => n.members.includes(member)).voltage;
const cur = (res, id) => res.branchRows.find((b) => b.id === id).current;

// KCL check on wire currents: net current into every terminal group must vanish apart from ground.
function checkWireCurrents(label, built, res, expectedAbs = {}) {
  const wc = Solver.computeWireCurrents(built.ctx, res.branchRows);
  console.log(`  ${wc ? 'PASS' : 'FAIL'}  ${label}: wire currents computed`);
  if (!wc) { failures++; return; }
  for (const [wireId, amps] of Object.entries(expectedAbs)) check(`|I| on wire ${wireId}`, Math.abs(wc.get(wireId)), amps, 1e-6);
}

// ---------------------------------------------------------------- 1. Starting example
console.log('\n1) Starting example: 12 V source, two 1 kOhm resistors in series');
{
  const b = build(
    [
      { id: 'V1', type: 'battery', label: 'V1', value: 12 },
      { id: 'R1', type: 'resistor', label: 'R1', value: 1000 },
      { id: 'R2', type: 'resistor', label: 'R2', value: 1000 },
      { id: 'G', type: 'ground', label: 'GND' }
    ],
    [['V1:b', 'R1:a'], ['R1:b', 'R2:a'], ['R2:b', 'V1:a'], ['V1:a', 'G:a']]
  );
  const r = Solver.simulateCircuit(b.ctx);
  check('I(R1) = 12 / 2k = 6 mA', cur(r, 'R1'), 0.006);
  check('I(R2) = 6 mA', cur(r, 'R2'), 0.006);
  check('V(R1.b) = 6 V', nodeV(r, 'R1.b'), 6);
  check('V(V1.b) = 12 V', nodeV(r, 'V1.b'), 12);
  check('Total load power = 72 mW', r.totalPower, 0.072);
  check('Equivalent resistance = 2 kOhm', r.equivalentResistance, 2000);
}

// ---------------------------------------------------------------- 2. Two sources
console.log('\n2) Two sources: V1=12 V via 1k, V2=5 V via 2k, both into node X, R3=3k to ground');
{
  const b = build(
    [
      { id: 'V1', type: 'battery', label: 'V1', value: 12 },
      { id: 'V2', type: 'battery', label: 'V2', value: 5 },
      { id: 'R1', type: 'resistor', label: 'R1', value: 1000 },
      { id: 'R2', type: 'resistor', label: 'R2', value: 2000 },
      { id: 'R3', type: 'resistor', label: 'R3', value: 3000 },
      { id: 'G', type: 'ground', label: 'GND' }
    ],
    [
      ['V1:b', 'R1:a'], ['V2:b', 'R2:a'], ['R1:b', 'R2:b'], ['R2:b', 'R3:a'],
      ['V1:a', 'G:a'], ['V2:a', 'G:a'], ['R3:b', 'G:a']
    ]
  );
  const r = Solver.simulateCircuit(b.ctx);
  // Hand calc (mA, kOhm):  (12-X)/1 + (5-X)/2 = X/3  ->  X = 87/11 V
  const X = 87 / 11;
  check('V(X) = 87/11 = 7.90909 V', nodeV(r, 'R3.a'), X);
  check('I(R1) = (12-X)/1k', cur(r, 'R1'), (12 - X) / 1000);
  check('I(R2) = (5-X)/2k  (negative: V2 is being charged)', cur(r, 'R2'), (5 - X) / 2000);
  check('I(R3) = X/3k', cur(r, 'R3'), X / 3000);
  check('KCL at X: I1 + I2 = I3', cur(r, 'R1') + cur(r, 'R2'), cur(r, 'R3'));
  check('Superposition: 12V alone gives X1 = 12*(2k||3k)/(1k+2k||3k)', 12 * 1.2 / 2.2 + 5 * (1000 * 3000 / 4000) / (2000 + 750), X, 1e-9);
}

// ---------------------------------------------------------------- 3. Op-amp circuits
function opampCircuit(name, parts, wires, checks, wireChecks = {}) {
  console.log(`\n${name}`);
  for (const gain of [1e9, 1e5]) {
    const clone = parts.map((p) => (p.type === 'opamp' ? { ...p, value: gain } : p));
    const b = build(clone, wires);
    const r = Solver.simulateCircuit(b.ctx);
    console.log(`  -- open-loop gain ${gain === 1e9 ? 'ideal' : gain}`);
    checks(r, gain, b);
    checkWireCurrents('wire currents', b, r, gain >= 1e9 ? wireChecks : {});
  }
}

// Closed-loop gain correction for finite A:  Vout = Vout_ideal / (1 + (1/beta)/A)
const finite = (ideal, noiseGain, A) => (A >= 1e9 ? ideal : ideal / (1 + noiseGain / A));

opampCircuit('3a) Inverting amplifier: Vin = 1 V, Rin = 1k, Rf = 10k, load 2k  (gain -10)',
  [
    { id: 'VIN', type: 'battery', label: 'Vin', value: 1 },
    { id: 'RIN', type: 'resistor', label: 'Rin', value: 1000 },
    { id: 'RF', type: 'resistor', label: 'Rf', value: 10000 },
    { id: 'RL', type: 'resistor', label: 'RL', value: 2000 },
    { id: 'U1', type: 'opamp', label: 'U1', value: 1e9 },
    { id: 'G', type: 'ground', label: 'GND' }
  ],
  [
    ['VIN:b', 'RIN:a'], ['RIN:b', 'U1:a'], ['RF:a', 'U1:a'], ['RF:b', 'U1:b'],
    ['U1:c', 'G:a'], ['VIN:a', 'G:a'], ['RL:a', 'U1:b'], ['RL:b', 'G:a']
  ],
  (r, A) => {
    const vout = finite(-10, 11, A);
    check('Vout', nodeV(r, 'U1.out'), vout);
    // Finite gain: V(in-) = -Vout/A, so Iin = (Vin - V(in-)) / Rin = (1 + Vout/A) / 1k
    check('Iin = (Vin - V(in-)) / Rin', cur(r, 'RIN'), A >= 1e9 ? 1e-3 : (1 + vout / A) / 1000);
    const vMinus = A >= 1e9 ? 0 : -vout / A;
    check('Output current into circuit = Vout/RL + (Vout - V(in-))/Rf', cur(r, 'U1'), vout / 2000 + (vout - vMinus) / 10000);
    if (A >= 1e9) check('Virtual ground: V(in-) = 0', nodeV(r, 'U1.in\u2212'), 0, 1e-9);
  }, { w8: 5e-3, w6: 1e-3 });

opampCircuit('3b) Non-inverting amplifier: Vin = 2 V, Rg = 1k, Rf = 4k  (gain 1 + 4 = 5)',
  [
    { id: 'VIN', type: 'battery', label: 'Vin', value: 2 },
    { id: 'RG', type: 'resistor', label: 'Rg', value: 1000 },
    { id: 'RF', type: 'resistor', label: 'Rf', value: 4000 },
    { id: 'U1', type: 'opamp', label: 'U1', value: 1e9 },
    { id: 'G', type: 'ground', label: 'GND' }
  ],
  [
    ['VIN:b', 'U1:c'], ['VIN:a', 'G:a'], ['RG:a', 'U1:a'], ['RG:b', 'G:a'],
    ['RF:a', 'U1:a'], ['RF:b', 'U1:b']
  ],
  (r, A) => {
    check('Vout', nodeV(r, 'U1.out'), finite(10, 5, A), 1e-9);
    if (A >= 1e9) check('V(in-) follows V(in+) = 2 V', nodeV(r, 'U1.in\u2212'), 2, 1e-9);
  });

opampCircuit('3c) Voltage follower: Vin = 3.3 V (gain +1)',
  [
    { id: 'VIN', type: 'battery', label: 'Vin', value: 3.3 },
    { id: 'RL', type: 'resistor', label: 'RL', value: 1000 },
    { id: 'U1', type: 'opamp', label: 'U1', value: 1e9 },
    { id: 'G', type: 'ground', label: 'GND' }
  ],
  [
    ['VIN:b', 'U1:c'], ['VIN:a', 'G:a'], ['U1:a', 'U1:b'], ['RL:a', 'U1:b'], ['RL:b', 'G:a']
  ],
  (r, A) => {
    check('Vout', nodeV(r, 'U1.out'), finite(3.3, 1, A), 1e-9);
    check('Output current = Vout / RL', cur(r, 'U1'), finite(3.3, 1, A) / 1000);
  });

opampCircuit('3d) Two sources + op-amp (inverting summer): V1 = 2 V via 1k, V2 = 3 V via 2k, Rf = 4k',
  [
    { id: 'V1', type: 'battery', label: 'V1', value: 2 },
    { id: 'V2', type: 'battery', label: 'V2', value: 3 },
    { id: 'R1', type: 'resistor', label: 'R1', value: 1000 },
    { id: 'R2', type: 'resistor', label: 'R2', value: 2000 },
    { id: 'RF', type: 'resistor', label: 'Rf', value: 4000 },
    { id: 'U1', type: 'opamp', label: 'U1', value: 1e9 },
    { id: 'G', type: 'ground', label: 'GND' }
  ],
  [
    ['V1:b', 'R1:a'], ['V2:b', 'R2:a'], ['R1:b', 'U1:a'], ['R2:b', 'U1:a'],
    ['RF:a', 'U1:a'], ['RF:b', 'U1:b'], ['U1:c', 'G:a'], ['V1:a', 'G:a'], ['V2:a', 'G:a']
  ],
  (r, A) => {
    // Vout = -Rf (V1/R1 + V2/R2) = -4 * (2 + 1.5) = -14 V ; noise gain = 1 + Rf/(R1||R2)
    const noiseGain = 1 + 4000 / (1000 * 2000 / 3000);
    check('Vout = -14 V', nodeV(r, 'U1.out'), finite(-14, noiseGain, A));
    check('Sum of input currents = 2/1k + 3/2k = 3.5 mA (ideal)', cur(r, 'R1') + cur(r, 'R2'), 3.5e-3, A >= 1e9 ? 1e-9 : 1e-4);
  });

// ---------------------------------------------------------------- 4. Error handling
console.log('\n4) Error handling');
{
  const b = build(
    [
      { id: 'VIN', type: 'battery', label: 'Vin', value: 1 },
      { id: 'U1', type: 'opamp', label: 'U1', value: 1e9 },
      { id: 'RL', type: 'resistor', label: 'RL', value: 1000 },
      { id: 'G', type: 'ground', label: 'GND' }
    ],
    [['VIN:b', 'U1:c'], ['VIN:a', 'G:a'], ['U1:a', 'G:a'], ['U1:b', 'RL:a'], ['RL:b', 'G:a']]
  );
  let msg = '';
  try { Solver.simulateCircuit(b.ctx); } catch (e) { msg = e.message; }
  const ok = /negative feedback/.test(msg);
  if (!ok) failures++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ideal op-amp with no feedback is rejected: "${msg}"`);

  const b2 = build(
    [
      { id: 'VIN', type: 'battery', label: 'Vin', value: 1 },
      { id: 'U1', type: 'opamp', label: 'U1', value: 1e9 },
      { id: 'RL', type: 'resistor', label: 'RL', value: 1000 },
      { id: 'G', type: 'ground', label: 'GND' }
    ],
    [['VIN:b', 'U1:c'], ['VIN:a', 'G:a'], ['U1:b', 'RL:a'], ['RL:b', 'G:a']]
  );
  msg = '';
  try { Solver.simulateCircuit(b2.ctx); } catch (e) { msg = e.message; }
  const ok2 = /not connected/.test(msg);
  if (!ok2) failures++;
  console.log(`  ${ok2 ? 'PASS' : 'FAIL'}  floating op-amp input is reported: "${msg}"`);
}

console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed');
process.exit(failures ? 1 : 0);
