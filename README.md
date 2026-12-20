# EC-project-semester-1

## Current Circuit Studio

A dependency-free DC circuit editor and simulator. Open `index.html` in a
browser to use it. The solver uses Modified Nodal Analysis (MNA).

### Using it

- Tap a part in the **Components** panel (or press its shortcut key) to add it,
  then drag it into place. Use the **Connect wire** tool (`W`) to tap two
  terminals or grid points. A terminal that sits on a wire is connected to it.
- Add a **Ground** and click **Run** to get node voltages, branch currents,
  power, animated current arrows and a PDF report (**Save PDF**).
- Select a part to edit its label and value. `R` rotates it by 45°, `Delete`
  removes it, `Ctrl+Z` / `Ctrl+Y` undo and redo.
- The starting example is a **12 V** source with two **1 kΩ** resistors in
  series (6 mA, 6 V at the midpoint). **New circuit** clears the workspace.

### Parts

DC voltage source, resistor, lamp, switch, ground, DC current source, the four
dependent sources (VCVS, CCVS, VCCS, CCCS) and the **op-amp**.

### Op-amp

- Pins: top-left is the inverting input (−), bottom-left is the
  non-inverting input (+), and the right side is the output. Add it with the
  **Op-amp** button or the `O` key.
- The value is the **open-loop gain A**. A gain of **1e9 or more** is treated
  as an ideal op-amp (exact "virtual short" model, default). Any smaller value
  uses the finite-gain model `Vout = A·(V+ − V−)`, for example `100000`.
- The output is referenced to ground. Select the op-amp and set **+Vcc** and
  **−Vcc** in Properties (default +15 V / −15 V; −Vcc = 0 models a single
  supply). If the linear answer would go past a rail, the output is clamped to
  that rail, the results list shows "saturated at +Vcc / −Vcc", and the input
  difference is no longer forced to zero. +Vcc must be greater than −Vcc.
  An ideal op-amp needs negative feedback, otherwise the solver reports an
  error.
- In the results, the op-amp row shows `Vout` as its voltage and the current it
  delivers from its output pin.

### Tests

`solver-tests.js` builds circuits without a browser and compares the solver
with hand calculations (series example, two-source node, inverting,
non-inverting, follower and summing amplifiers, ideal and finite gain):

```
node solver-tests.js
node acceptance-tests.js
```

`acceptance-tests.js` covers the checklist circuits (series-parallel, two
sources, bridge, error messages, edit/delete) plus op-amp circuits with
feedback loops (cascade, difference amp, instrumentation amp, a loop through
two op-amps) and the supply-rail clipping.

### Files

- `index.html`: interface
- `styles.css`: layout and symbol styling
- `solver.js`: node identification and MNA solver
- `app.js`: editor, drawing, simulation display
- `pdf-report.js`: PDF report generator
- `solver-tests.js`, `acceptance-tests.js`: solver checks (run with Node)
