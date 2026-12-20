/* =========================================================================
   3. CIRCUIT STUDIO APPLICATION (UI, Undo/Redo, Node Labels, Diagnostics)
   ========================================================================= */
(() => {
  'use strict';

  const svgNS = 'http://www.w3.org/2000/svg';
  const canvas = document.getElementById('circuit-canvas');
  const wireLayer = document.getElementById('wire-layer');
  const componentLayer = document.getElementById('component-layer');
  const connectionLayer = document.getElementById('connection-layer');
  const ghostLayer = document.getElementById('ghost-layer');
  const toast = document.getElementById('toast');

  const state = {
    components: [],
    wires: [],
    selected: null,
    tool: 'select',
    pendingTerminal: null,
    wireTarget: null,
    nextId: 1,
    dragging: null,
    panning: null
  };

  // Undo / Redo History Stacks
  const history = {
    undoStack: [],
    redoStack: [],
    limit: 60
  };

  const byId = (id) => document.getElementById(id);

  function captureSnapshot() {
    return JSON.stringify({
      components: state.components.map((c) => ({ ...c })),
      wires: state.wires.map((w) => ({ ...w })),
      selected: state.selected,
      nextId: state.nextId
    });
  }

  function updateHistoryButtons() {
    const undoBtn = byId('undo-button');
    const redoBtn = byId('redo-button');
    if (undoBtn) undoBtn.disabled = history.undoStack.length === 0;
    if (redoBtn) redoBtn.disabled = history.redoStack.length === 0;
  }

  function pushHistory(snapshot = captureSnapshot()) {
    if (history.undoStack[history.undoStack.length - 1] === snapshot) return;
    history.undoStack.push(snapshot);
    if (history.undoStack.length > history.limit) history.undoStack.shift();
    history.redoStack = [];
    updateHistoryButtons();
  }

  function applySnapshot(snapshotStr) {
    const data = JSON.parse(snapshotStr);
    state.components = data.components;
    state.wires = data.wires;
    state.selected = data.selected;
    state.nextId = data.nextId;
    state.pendingTerminal = null;
    ghostLayer.replaceChildren();
    clearWireTarget();
    wireRoutes.clear();
    wireRouteSignature = '';
    updateInspector();
    invalidateSimulation();
    render();
    updateHistoryButtons();
  }

  function undo() {
    if (!history.undoStack.length) return;
    history.redoStack.push(captureSnapshot());
    const prev = history.undoStack.pop();
    applySnapshot(prev);
    showToast('Undid last change');
  }

  function redo() {
    if (!history.redoStack.length) return;
    history.undoStack.push(captureSnapshot());
    const next = history.redoStack.pop();
    applySnapshot(next);
    showToast('Redid change');
  }

  // Multi-touch pointer tracking for 1-finger pan and 2-finger pinch-to-zoom
  const activePointers = new Map();
  let pinchState = null;
  let backgroundTouch = null;

  const wireRoutes = new Map();
  let wireRouteSignature = '';

  // Smoothly interpolated camera state
  const camera = { x: 0, y: 0, width: 1000, height: 650 };
  const targetCamera = { x: 0, y: 0, width: 1000, height: 650 };
  let cameraAnimFrame = null;

  let spacePressed = false;
  let latestSimulation = null;
  let hasValidSimulation = false;
  let toastTimer;

  const definitions = {
    battery: { name: 'DC voltage source', label: 'V', value: 9, unit: 'V', valueName: 'Voltage (Vb − Va)', terminals: 48 },
    isource: { name: 'DC current source', label: 'I', value: 0.05, unit: 'A', valueName: 'Current (a → b)', terminals: 48 },
    vcvs: { name: 'Voltage-dep V source (VCVS)', label: 'E', value: 2, unit: 'V/V', valueName: 'Voltage Gain (μ)', terminals: 48, dependent: 'voltage' },
    ccvs: { name: 'Current-dep V source (CCVS)', label: 'H', value: 100, unit: 'Ω (V/A)', valueName: 'Transresistance (r)', terminals: 48, dependent: 'current' },
    vccs: { name: 'Voltage-dep I source (VCCS)', label: 'G', value: 0.01, unit: 'S (A/V)', valueName: 'Transconductance (g)', terminals: 48, dependent: 'voltage' },
    cccs: { name: 'Current-dep I source (CCCS)', label: 'F', value: 2, unit: 'A/A', valueName: 'Current Gain (β)', terminals: 48, dependent: 'current' },
    resistor: { name: 'Resistor', label: 'R', value: 220, unit: 'Ω', valueName: 'Resistance', terminals: 72 },
    lamp: { name: 'Lamp', label: 'L', value: 100, unit: 'Ω', valueName: 'Resistance', terminals: 48 },
    opamp: { name: 'Op-amp', label: 'U', value: 1e9, unit: 'V/V', valueName: 'Open-loop gain (A) — 1e9 or more = ideal', terminals: 48 },
    switch: { name: 'Switch', label: 'S', value: null, unit: '', valueName: '', terminals: 48 },
    ground: { name: 'Ground', label: 'GND', value: null, unit: '', valueName: '', terminals: 0 },
    junction: { name: 'Node', label: 'N', value: null, unit: '', valueName: '', terminals: 0 }
  };

  const isDependentType = (type) => Boolean(definitions[type]?.dependent);
  const isSourceType = (type) => ['battery', 'isource', 'vcvs', 'ccvs', 'vccs', 'cccs'].includes(type);

  const GRID = 24;
  const SNAP_RADIUS = 20;
  const COMPONENT_LABEL_DISTANCE = 26;
  const COMPONENT_VALUE_DISTANCE = 38;
  const COMPONENT_VOLTAGE_DISTANCE = 50;

  const makeSvg = (name, attrs = {}) => {
    const element = document.createElementNS(svgNS, name);
    for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, value);
    return element;
  };
  const terminalId = (component, side) => `${component.id}:${side}`;
  const componentById = (id) => state.components.find((component) => component.id === id);
  // Op-amp pins: a = inverting input (−), c = non-inverting input (+), b = output.
  const terminalSides = (component) => (component.type === 'ground' || component.type === 'junction')
    ? ['a']
    : component.type === 'opamp' ? ['a', 'b', 'c'] : ['a', 'b'];
  const snapNode = (point) => ({ x: Math.round(point.x / GRID) * GRID, y: Math.round(point.y / GRID) * GRID });
  const realComponents = () => state.components.filter((component) => component.type !== 'junction');

  function stepCameraAnimation() {
    const ease = 0.28;
    const dx = targetCamera.x - camera.x;
    const dy = targetCamera.y - camera.y;
    const dw = targetCamera.width - camera.width;
    const dh = targetCamera.height - camera.height;

    if (Math.abs(dx) < 0.05 && Math.abs(dy) < 0.05 && Math.abs(dw) < 0.05 && Math.abs(dh) < 0.05) {
      camera.x = targetCamera.x;
      camera.y = targetCamera.y;
      camera.width = targetCamera.width;
      camera.height = targetCamera.height;
      renderCamera();
      cameraAnimFrame = null;
      return;
    }

    camera.x += dx * ease;
    camera.y += dy * ease;
    camera.width += dw * ease;
    camera.height += dh * ease;
    renderCamera();
    cameraAnimFrame = requestAnimationFrame(stepCameraAnimation);
  }

  function scheduleCameraRender(immediate = false) {
    if (immediate) {
      if (cameraAnimFrame) {
        cancelAnimationFrame(cameraAnimFrame);
        cameraAnimFrame = null;
      }
      camera.x = targetCamera.x;
      camera.y = targetCamera.y;
      camera.width = targetCamera.width;
      camera.height = targetCamera.height;
      renderCamera();
      return;
    }
    if (!cameraAnimFrame) {
      cameraAnimFrame = requestAnimationFrame(stepCameraAnimation);
    }
  }

  function syncCameraAspect(preserveCenter = true) {
    const bounds = canvas.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    const aspect = bounds.height / bounds.width;
    const newHeight = targetCamera.width * aspect;
    if (preserveCenter) {
      const centerY = targetCamera.y + targetCamera.height / 2;
      targetCamera.y = centerY - newHeight / 2;
    }
    targetCamera.height = newHeight;
    scheduleCameraRender(true);
  }

  function zoomAroundSvgPoint(svgPt, scaleFactor, immediate = false) {
    const bounds = canvas.getBoundingClientRect();
    const aspect = (bounds.width && bounds.height) ? (bounds.height / bounds.width) : 0.65;
    const newWidth = Math.max(360, Math.min(2600, targetCamera.width * scaleFactor));
    const newHeight = newWidth * aspect;
    const xRatio = (svgPt.x - targetCamera.x) / targetCamera.width;
    const yRatio = (svgPt.y - targetCamera.y) / targetCamera.height;
    targetCamera.x = svgPt.x - xRatio * newWidth;
    targetCamera.y = svgPt.y - yRatio * newHeight;
    targetCamera.width = newWidth;
    targetCamera.height = newHeight;
    document.querySelector('.zoom-label').textContent = `${Math.round((1000 / newWidth) * 100)}%`;
    scheduleCameraRender(immediate);
  }

  function fitCircuitInView() {
    const bounds = canvas.getBoundingClientRect();
    const aspect = (bounds.width && bounds.height) ? (bounds.height / bounds.width) : 0.65;
    const comps = realComponents();
    if (!comps.length) {
      targetCamera.width = 1000;
      targetCamera.height = 1000 * aspect;
      targetCamera.x = 0;
      targetCamera.y = (650 - targetCamera.height) / 2;
      document.querySelector('.zoom-label').textContent = '100%';
      scheduleCameraRender(false);
      return;
    }
    const pts = comps.flatMap((c) => [
      { x: c.x - 90, y: c.y - 75 },
      { x: c.x + 90, y: c.y + 75 }
    ]);
    const minX = Math.min(...pts.map((p) => p.x));
    const maxX = Math.max(...pts.map((p) => p.x));
    const minY = Math.min(...pts.map((p) => p.y));
    const maxY = Math.max(...pts.map((p) => p.y));
    const spanW = Math.max(480, (maxX - minX) * 1.25);
    const spanH = Math.max(320, (maxY - minY) * 1.25);
    const targetWidth = Math.max(400, Math.min(2200, Math.max(spanW, spanH / aspect)));
    const targetHeight = targetWidth * aspect;
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    targetCamera.width = targetWidth;
    targetCamera.height = targetHeight;
    targetCamera.x = cx - targetWidth / 2;
    targetCamera.y = cy - targetHeight / 2;
    document.querySelector('.zoom-label').textContent = `${Math.round((1000 / targetWidth) * 100)}%`;
    scheduleCameraRender(false);
  }

  function getTerminalPositionFor(component, side, cx = component.x, cy = component.y) {
    const radians = component.rotation * Math.PI / 180;
    const reach = definitions[component.type].terminals;
    // Local offsets in px before rotation. Op-amp inputs sit one grid step above/below the axis.
    let local;
    if (component.type === 'ground') local = { x: 0, y: -reach };
    else if (component.type === 'opamp') local = side === 'b' ? { x: reach, y: 0 } : { x: -reach, y: side === 'a' ? -GRID : GRID };
    else local = { x: side === 'a' ? -reach : reach, y: 0 };
    return {
      x: cx + local.x * Math.cos(radians) - local.y * Math.sin(radians),
      y: cy + local.x * Math.sin(radians) + local.y * Math.cos(radians)
    };
  }

  function getTerminalPosition(id) {
    const [componentId, side] = id.split(':');
    const component = componentById(componentId);
    if (!component) return null;
    return getTerminalPositionFor(component, side);
  }

  function getComponentReadoutOffsets(component) {
    const sinR = Math.abs(Math.sin(component.rotation * Math.PI / 180));
    const sideways = sinR > 0.9;
    const slanted = !sideways && sinR > 0.2;
    const isAmp = component.type === 'opamp';
    const extraOffset = (component.type === 'ground' ? 8 : slanted ? 16 : 0) + (isAmp ? 16 : 0);

    if (sideways) {
      const sx = isAmp ? 48 : 26;
      return {
        sideways: true,
        label: [sx, -8],
        value: [sx, 4],
        voltage: [sx, 16]
      };
    }

    return {
      sideways: false,
      label: [0, COMPONENT_LABEL_DISTANCE + extraOffset],
      value: [0, COMPONENT_VALUE_DISTANCE + extraOffset],
      voltage: [0, COMPONENT_VOLTAGE_DISTANCE + extraOffset]
    };
  }

  function getComponentVoltageText(component) {
    if (!latestSimulation) return '';
    const branch = latestSimulation.branchRows.find((row) => row.id === component.id);
    if (!branch || branch.voltage === null || !Number.isFinite(branch.voltage)) return '';
    return `${formatNumber(Math.abs(branch.voltage) < 1e-9 ? 0 : Number(branch.voltage.toPrecision(5)))} V`;
  }

  function findComponentSnapCenter(component, rawCenter) {
    let bestCenter = snapNode(rawCenter);
    let bestDist = SNAP_RADIUS;
    let snapTargetPoint = null;

    for (const side of terminalSides(component)) {
      const termPos = getTerminalPositionFor(component, side, rawCenter.x, rawCenter.y);
      for (const other of state.components) {
        if (other.id === component.id) continue;
        for (const otherSide of terminalSides(other)) {
          const otherPos = getTerminalPosition(terminalId(other, otherSide));
          if (!otherPos) continue;
          const dist = Math.hypot(otherPos.x - termPos.x, otherPos.y - termPos.y);
          if (dist < bestDist) {
            bestDist = dist;
            bestCenter = {
              x: rawCenter.x + (otherPos.x - termPos.x),
              y: rawCenter.y + (otherPos.y - termPos.y)
            };
            snapTargetPoint = otherPos;
          }
        }
      }
    }

    if (!snapTargetPoint) {
      for (const side of terminalSides(component)) {
        const termPos = getTerminalPositionFor(component, side, rawCenter.x, rawCenter.y);
        for (const wire of state.wires) {
          if (wire.from.startsWith(`${component.id}:`) || wire.to.startsWith(`${component.id}:`)) continue;
          const pA = getTerminalPosition(wire.from);
          const pB = getTerminalPosition(wire.to);
          if (!pA || !pB) continue;
          const { dist, proj } = window.CircuitSolver.pointToSegmentDist(termPos, pA, pB);
          if (dist < bestDist) {
            bestDist = dist;
            bestCenter = {
              x: rawCenter.x + (proj.x - termPos.x),
              y: rawCenter.y + (proj.y - termPos.y)
            };
            snapTargetPoint = proj;
          }
        }
      }
    }

    return { center: bestCenter, snapPoint: snapTargetPoint };
  }

  function showSnapIndicator(point) {
    if (!point) {
      ghostLayer.querySelectorAll('.snap-ring').forEach((el) => el.remove());
      return;
    }
    let ring = ghostLayer.querySelector('.snap-ring');
    if (!ring) {
      ring = makeSvg('circle', { r: 8, class: 'wire-preview-end snap-ring' });
      ghostLayer.append(ring);
    }
    ring.setAttribute('cx', point.x);
    ring.setAttribute('cy', point.y);
  }

  function attachComponentToWires(component) {
    let attached = false;
    for (const side of terminalSides(component)) {
      const termId = terminalId(component, side);
      const termPos = getTerminalPosition(termId);
      if (!termPos) continue;

      const snapshotWires = [...state.wires];
      for (const wire of snapshotWires) {
        if (wire.from === termId || wire.to === termId) continue;
        const pA = getTerminalPosition(wire.from);
        const pB = getTerminalPosition(wire.to);
        if (!pA || !pB) continue;

        const { dist, proj } = window.CircuitSolver.pointToSegmentDist(termPos, pA, pB);
        if (dist < 4) {
          const distA = Math.hypot(proj.x - pA.x, proj.y - pA.y);
          const distB = Math.hypot(proj.x - pB.x, proj.y - pB.y);
          if (distA < 4) {
            if (!state.wires.some((w) => (w.from === termId && w.to === wire.from) || (w.from === wire.from && w.to === termId))) {
              state.wires.push({ id: `w${state.nextId++}`, from: termId, to: wire.from });
              attached = true;
            }
          } else if (distB < 4) {
            if (!state.wires.some((w) => (w.from === termId && w.to === wire.to) || (w.from === wire.to && w.to === termId))) {
              state.wires.push({ id: `w${state.nextId++}`, from: termId, to: wire.to });
              attached = true;
            }
          } else {
            state.wires = state.wires.filter((w) => w.id !== wire.id);
            state.wires.push(
              { id: `w${state.nextId++}`, from: wire.from, to: termId },
              { id: `w${state.nextId++}`, from: termId, to: wire.to }
            );
            attached = true;
          }
          break;
        }
      }
    }
    return attached;
  }

  function pruneJunctions() {
    const used = new Set(state.wires.flatMap((wire) => [wire.from, wire.to]));
    if (state.pendingTerminal) used.add(state.pendingTerminal);
    state.components = state.components.filter((component) => component.type !== 'junction' || used.has(`${component.id}:a`));
  }

  function addJunction(x, y) {
    const junction = { id: `c${state.nextId++}`, type: 'junction', x, y, rotation: 0, label: 'N', value: null, closed: true };
    state.components.push(junction);
    return junction;
  }

  function nodeTerminalAt(point) {
    for (const component of state.components) {
      for (const side of terminalSides(component)) {
        const id = terminalId(component, side);
        const position = getTerminalPosition(id);
        if (position && Math.hypot(position.x - point.x, position.y - point.y) < 10) return id;
      }
    }
    return terminalId(addJunction(point.x, point.y), 'a');
  }

  function findClosestWirePoint(point, maxDist = 14) {
    let best = null;
    let bestDist = maxDist;
    for (const wire of state.wires) {
      const pA = getTerminalPosition(wire.from);
      const pB = getTerminalPosition(wire.to);
      if (!pA || !pB) continue;
      const { dist, proj } = window.CircuitSolver.pointToSegmentDist(point, pA, pB);
      if (dist < bestDist) {
        bestDist = dist;
        best = { wire, point: proj };
      }
    }
    return best;
  }

  function wireNodeClick(id) {
    if (!state.pendingTerminal) {
      state.pendingTerminal = id;
      byId('wire-instruction-text').textContent = 'Tap another node or wire point to connect';
      renderComponents();
      renderWirePreview(getTerminalPosition(id));
      return;
    }
    addWire(state.pendingTerminal, id);
  }

  function showToast(message) {
    toast.textContent = message;
    toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove('show'), 2400);
  }

  function defaultControlIdFor(excludeId) {
    const preferred = realComponents().find((c) => c.id !== excludeId && (c.type === 'resistor' || c.type === 'lamp' || c.type === 'battery'));
    return preferred ? preferred.id : (realComponents().find((c) => c.id !== excludeId && c.type !== 'ground' && c.type !== 'opamp')?.id || '');
  }

  function addComponent(type, x, y, rotation = 0, overrides = {}, recordUndo = true) {
    const snapBefore = recordUndo ? captureSnapshot() : null;
    const definition = definitions[type];
    const id = `c${state.nextId++}`;
    const component = {
      id,
      type,
      x,
      y,
      rotation,
      label: overrides.label || (type === 'ground' ? 'GND' : `${definition.label}${state.components.filter((item) => item.type === type).length + 1}`),
      value: overrides.value ?? definition.value,
      closed: overrides.closed ?? true,
      controlId: isDependentType(type) ? (overrides.controlId || defaultControlIdFor(id)) : null
    };
    if (type === 'opamp') {
      component.vccPos = overrides.vccPos ?? 15;
      component.vccNeg = overrides.vccNeg ?? -15;
    }
    state.components.push(component);
    if (recordUndo && snapBefore) pushHistory(snapBefore);
    selectComponent(component.id);
    render();
    return component;
  }

  function addWire(from, to) {
    if (from === to) {
      showToast('Choose a different node for the other end.');
      return;
    }
    if (state.wires.some((wire) => (wire.from === from && wire.to === to) || (wire.from === to && wire.to === from))) {
      showToast('Those nodes are already connected.');
      return;
    }
    const snapBefore = captureSnapshot();
    state.wires.push({ id: `w${state.nextId++}`, from, to });
    state.selected = null;
    pushHistory(snapBefore);
    setTool('select');
    render();
    updateInspector();
    invalidateSimulation();
  }

  function addComponentSymbol(group, component) {
    const offsets = getComponentReadoutOffsets(component);

    const label = makeSvg('text', {
      x: 0,
      y: 0,
      class: 'component-label',
      transform: `rotate(${-component.rotation}) translate(${offsets.label[0]} ${offsets.label[1]})`
    });
    if (offsets.sideways) label.style.textAnchor = 'start';
    label.textContent = component.label;

    const value = makeSvg('text', {
      x: 0,
      y: 0,
      class: 'component-value',
      transform: `rotate(${-component.rotation}) translate(${offsets.value[0]} ${offsets.value[1]})`
    });
    if (offsets.sideways) value.style.textAnchor = 'start';
    const ctrlComp = isDependentType(component.type) ? componentById(component.controlId) : null;
    const ctrlName = ctrlComp ? ctrlComp.label : '?';

    if (component.type === 'battery') value.textContent = `${formatNumber(component.value)} V`;
    else if (component.type === 'isource') value.textContent = `${formatNumber(component.value)} A`;
    else if (component.type === 'vcvs') value.textContent = `${formatNumber(component.value)}·V(${ctrlName})`;
    else if (component.type === 'ccvs') value.textContent = `${formatNumber(component.value)}·I(${ctrlName})`;
    else if (component.type === 'vccs') value.textContent = `${formatNumber(component.value)}·V(${ctrlName})`;
    else if (component.type === 'cccs') value.textContent = `${formatNumber(component.value)}·I(${ctrlName})`;
    else if (component.type === 'resistor' || component.type === 'lamp') value.textContent = `${formatNumber(component.value)} Ω`;
    else if (component.type === 'opamp') {
      const gainText = component.value >= 1e9 ? 'ideal' : `A = ${formatNumber(component.value)}`;
      value.textContent = Number.isFinite(component.vccPos) && Number.isFinite(component.vccNeg)
        ? `${gainText} · ${formatNumber(component.vccNeg)}/+${formatNumber(component.vccPos)} V`
        : gainText;
    }
    else if (component.type === 'switch') value.textContent = component.closed ? 'closed' : 'open';

    const voltageText = getComponentVoltageText(component);
    const voltageLabel = makeSvg('text', {
      x: 0,
      y: 0,
      class: 'component-value',
      transform: `rotate(${-component.rotation}) translate(${offsets.voltage[0]} ${offsets.voltage[1]})`
    });
    if (offsets.sideways) voltageLabel.style.textAnchor = 'start';
    voltageLabel.textContent = voltageText ? `V = ${voltageText}` : '';

    const symbol = makeSvg('g', { class: `component-symbol${component.type === 'lamp' ? ' accent' : ''}` });

    if (component.type === 'battery') {
      symbol.append(makeSvg('line', { x1: -48, y1: 0, x2: -10, y2: 0 }));
      symbol.append(makeSvg('line', { x1: 10, y1: 0, x2: 48, y2: 0 }));
      symbol.append(makeSvg('line', { x1: -5, y1: -13, x2: -5, y2: 13 }));
      symbol.append(makeSvg('line', { x1: 5, y1: -21, x2: 5, y2: 21 }));
      const minus = makeSvg('text', { x: -28, y: -10, fill: 'var(--muted)', stroke: 'none', 'font-size': 10, 'text-anchor': 'middle' });
      minus.textContent = '−';
      const plus = makeSvg('text', { x: 28, y: -10, fill: 'var(--muted)', stroke: 'none', 'font-size': 10, 'text-anchor': 'middle' });
      plus.textContent = '+';
      symbol.append(minus, plus);
    } else if (component.type === 'isource') {
      symbol.append(
        makeSvg('line', { x1: -48, y1: 0, x2: -18, y2: 0 }),
        makeSvg('line', { x1: 18, y1: 0, x2: 48, y2: 0 }),
        makeSvg('circle', { cx: 0, cy: 0, r: 18 }),
        makeSvg('line', { x1: -10, y1: 0, x2: 9, y2: 0, stroke: 'var(--mint)' }),
        makeSvg('path', { d: 'M 4 -4 L 10 0 L 4 4', fill: 'none', stroke: 'var(--mint)' })
      );
    } else if (isDependentType(component.type)) {
      symbol.append(
        makeSvg('line', { x1: -48, y1: 0, x2: -21, y2: 0 }),
        makeSvg('line', { x1: 21, y1: 0, x2: 48, y2: 0 }),
        makeSvg('polygon', { points: '0,-21 21,0 0,21 -21,0' })
      );
      if (component.type === 'vcvs' || component.type === 'ccvs') {
        const minus = makeSvg('text', { x: -8, y: 3.5, fill: 'var(--muted)', stroke: 'none', 'font-size': 11, 'font-weight': '700', 'text-anchor': 'middle' });
        minus.textContent = '−';
        const plus = makeSvg('text', { x: 8, y: 3.5, fill: 'var(--mint)', stroke: 'none', 'font-size': 11, 'font-weight': '700', 'text-anchor': 'middle' });
        plus.textContent = '+';
        symbol.append(minus, plus);
      } else {
        symbol.append(
          makeSvg('line', { x1: -10, y1: 0, x2: 9, y2: 0, stroke: 'var(--mint)' }),
          makeSvg('path', { d: 'M 4 -4 L 10 0 L 4 4', fill: 'none', stroke: 'var(--mint)' })
        );
      }
    } else if (component.type === 'opamp') {
      symbol.append(
        makeSvg('line', { x1: -48, y1: -24, x2: -28, y2: -24 }),
        makeSvg('line', { x1: -48, y1: 24, x2: -28, y2: 24 }),
        makeSvg('line', { x1: 36, y1: 0, x2: 48, y2: 0 }),
        makeSvg('polygon', { points: '-28,-40 -28,40 36,0' })
      );
      const minus = makeSvg('text', { x: -21, y: -20, fill: 'var(--muted)', stroke: 'none', 'font-size': 12, 'font-weight': '700', 'text-anchor': 'middle' });
      minus.textContent = '−';
      const plus = makeSvg('text', { x: -21, y: 28, fill: 'var(--mint)', stroke: 'none', 'font-size': 12, 'font-weight': '700', 'text-anchor': 'middle' });
      plus.textContent = '+';
      symbol.append(minus, plus);
    } else if (component.type === 'resistor') {
      symbol.append(makeSvg('line', { x1: -72, y1: 0, x2: -18, y2: 0 }));
      symbol.append(makeSvg('path', { d: 'M -18 0 L -15 -7 L -9 7 L -3 -7 L 3 7 L 9 -7 L 15 7 L 18 0' }));
      symbol.append(makeSvg('line', { x1: 18, y1: 0, x2: 72, y2: 0 }));
    } else if (component.type === 'lamp') {
      symbol.append(makeSvg('line', { x1: -48, y1: 0, x2: -20, y2: 0 }));
      symbol.append(makeSvg('circle', { cx: 0, cy: 0, r: 20 }));
      symbol.append(makeSvg('line', { x1: 20, y1: 0, x2: 48, y2: 0 }));
      symbol.append(makeSvg('line', { x1: -8, y1: -8, x2: 8, y2: 8 }));
      symbol.append(makeSvg('line', { x1: -8, y1: 8, x2: 8, y2: -8 }));
    } else if (component.type === 'ground') {
      symbol.append(
        makeSvg('line', { x1: 0, y1: 0, x2: 0, y2: 8 }),
        makeSvg('line', { x1: -13, y1: 8, x2: 13, y2: 8 }),
        makeSvg('line', { x1: -8, y1: 14, x2: 8, y2: 14 }),
        makeSvg('line', { x1: -3, y1: 20, x2: 3, y2: 20 })
      );
    } else {
      symbol.append(makeSvg('line', { x1: -48, y1: 0, x2: -10, y2: 0 }));
      symbol.append(makeSvg('line', { x1: 10, y1: 0, x2: 48, y2: 0 }));
      symbol.append(makeSvg('circle', { cx: -10, cy: 0, r: 2.4, fill: 'var(--mint)' }));
      symbol.append(makeSvg('circle', { cx: 10, cy: 0, r: 2.4, fill: 'var(--mint)' }));
      symbol.append(makeSvg('line', {
        x1: -10, y1: 0, x2: component.closed ? 10 : 7, y2: component.closed ? 0 : -14,
        class: 'switch-arm'
      }));
    }

    group.append(symbol, label, value, voltageLabel);
    if (component.type === 'switch') symbol.style.cursor = 'pointer';
  }

  function appendTerminalWithTouchTarget(tid, point, isConnected, isPending, isJunction) {
    const hitRadius = state.tool === 'wire' ? 18 : 14;
    const hitCircle = makeSvg('circle', {
      cx: point.x,
      cy: point.y,
      r: hitRadius,
      class: 'terminal-hit',
      'data-terminal': tid
    });
    const visRadius = isJunction
      ? (state.tool === 'wire' ? 6.5 : 4.5)
      : (state.tool === 'wire' ? 7.5 : 5.4);
    const terminal = makeSvg('circle', {
      cx: point.x,
      cy: point.y,
      r: visRadius,
      class: `terminal${isJunction ? ' node-dot' : ''}${isConnected ? ' connected' : ''}${isPending ? ' pending' : ''}`,
      'data-terminal': tid
    });
    const handleTap = (event) => onTerminalClick(event, tid);
    hitCircle.addEventListener('click', handleTap);
    terminal.addEventListener('click', handleTap);
    connectionLayer.append(hitCircle, terminal);
  }

  function renderComponents() {
    componentLayer.replaceChildren();
    connectionLayer.replaceChildren();
    const links = window.CircuitSolver.getConnectivityLinks(state, getTerminalPosition, terminalSides, terminalId);
    const connectedTerminals = new Set(links.flat());

    for (const component of state.components) {
      if (component.type === 'junction') {
        const id = terminalId(component, 'a');
        appendTerminalWithTouchTarget(id, { x: component.x, y: component.y }, connectedTerminals.has(id), state.pendingTerminal === id, true);
        continue;
      }

      const group = makeSvg('g', {
        class: `component${state.selected === component.id ? ' selected' : ''}`,
        transform: `translate(${component.x} ${component.y}) rotate(${component.rotation})`,
        'data-id': component.id
      });

      const isGround = component.type === 'ground';
      const outline = makeSvg('rect', {
        class: 'selection-outline',
        x: isGround ? -26 : -(definitions[component.type].terminals + 12),
        y: isGround ? -10 : (component.type === 'opamp' ? -46 : -28),
        width: isGround ? 52 : (definitions[component.type].terminals + 12) * 2,
        height: isGround ? 60 : (component.type === 'opamp' ? 92 : 88),
        rx: 6,
        fill: 'transparent',
        stroke: 'transparent',
        'stroke-width': 1.3
      });
      group.append(outline);
      addComponentSymbol(group, component);

      group.addEventListener('pointerdown', onComponentPointerDown);
      group.addEventListener('click', (event) => {
        if (state.tool === 'wire') return;
        event.stopPropagation();
        selectComponent(component.id);
      });
      group.addEventListener('dblclick', (event) => {
        if (component.type !== 'switch') return;
        event.stopPropagation();
        pushHistory();
        component.closed = !component.closed;
        render();
        updateInspector();
        invalidateSimulation();
      });
      componentLayer.append(group);

      for (const side of terminalSides(component)) {
        const tid = terminalId(component, side);
        const point = getTerminalPosition(tid);
        appendTerminalWithTouchTarget(tid, point, connectedTerminals.has(tid), state.pendingTerminal === tid, false);
      }
    }
  }

  function routePath(start, end) {
    return `M ${start.x} ${start.y} L ${end.x} ${end.y}`;
  }

  function renderWirePreview(end) {
    const start = getTerminalPosition(state.pendingTerminal);
    if (!start) return;
    let path = ghostLayer.querySelector('.wire-preview');
    let endpoint = ghostLayer.querySelector('.wire-preview-end');
    if (!path || !endpoint) {
      path = makeSvg('path', { class: 'wire-preview' });
      endpoint = makeSvg('circle', { r: 5.5, class: 'wire-preview-end' });
      ghostLayer.replaceChildren(path, endpoint);
    }
    path.setAttribute('d', routePath(start, end));
    endpoint.setAttribute('cx', end.x);
    endpoint.setAttribute('cy', end.y);
  }

  function clearWireTarget() {
    state.wireTarget?.classList.remove('target');
    state.wireTarget = null;
  }

  function renderWires() {
    wireLayer.replaceChildren();
    const signature = JSON.stringify([
      state.components.map(({ id, x, y, rotation }) => [id, x, y, rotation]),
      state.wires.map(({ id, from, to }) => [id, from, to])
    ]);
    if (signature !== wireRouteSignature || wireRoutes.size !== state.wires.length) {
      wireRoutes.clear();
      wireRouteSignature = signature;
      if (!state.wires.length) return;
      state.wires.forEach((wire) => {
        const from = getTerminalPosition(wire.from);
        const to = getTerminalPosition(wire.to);
        if (from && to) {
          wireRoutes.set(wire.id, { points: [from, to], terminals: [wire.from, wire.to], path: routePath(from, to) });
        }
      });
    }

    state.wires.forEach((wire) => {
      const route = wireRoutes.get(wire.id);
      if (!route) return;
      const underlay = makeSvg('path', { d: route.path, class: 'wire-underlay', 'data-wire': wire.id });
      const path = makeSvg('path', { d: route.path, class: 'wire-hit', 'data-wire': wire.id });
      path.addEventListener('click', (event) => {
        event.stopPropagation();
        if (state.tool === 'wire') {
          const clickPt = clientToSvg(event);
          pushHistory();
          const id = splitWireAt(wire, clickPt);
          render();
          wireNodeClick(id);
          return;
        }
        state.selected = wire.id;
        updateInspector();
        render();
      });
      wireLayer.append(underlay, path, makeSvg('path', {
        d: route.path,
        class: `wire${state.selected === wire.id ? ' selected' : ''}`,
        'data-wire': wire.id
      }));
    });
    renderJoints();
    renderWireArrows();
  }

  function renderJoints() {
    wireLayer.querySelectorAll('.wire-joint').forEach((joint) => joint.remove());
    const degree = new Map();
    for (const wire of state.wires) {
      for (const id of [wire.from, wire.to]) degree.set(id, (degree.get(id) || 0) + 1);
    }
    for (const [id, count] of degree) {
      const component = componentById(id.split(':')[0]);
      if (!component || count < (component.type === 'junction' ? 3 : 2)) continue;
      const point = getTerminalPosition(id);
      if (point) {
        wireLayer.append(makeSvg('circle', { cx: point.x, cy: point.y, r: 5.5, class: 'wire-joint' }));
      }
    }
  }

  function renderWireArrows() {
    wireLayer.querySelectorAll('.wire-arrow').forEach((arrow) => arrow.remove());
    if (!latestSimulation) return;
    const currents = window.CircuitSolver.computeWireCurrents(
      { state, getTerminalPosition, terminalSides, terminalId },
      latestSimulation.branchRows
    );
    if (!currents) return;

    for (const wire of state.wires) {
      const amount = currents.get(wire.id);
      if (!amount || Math.abs(amount) < 1e-9) continue;
      const from = getTerminalPosition(wire.from);
      const to = getTerminalPosition(wire.to);
      if (!from || !to) continue;
      const start = amount > 0 ? from : to;
      const end = amount > 0 ? to : from;
      const length = Math.hypot(end.x - start.x, end.y - start.y);
      if (length < 36) continue;
      const angle = Math.atan2(end.y - start.y, end.x - start.x) * 180 / Math.PI;
      const midX = (start.x + end.x) / 2;
      const midY = (start.y + end.y) / 2;
      wireLayer.append(makeSvg('path', {
        d: 'M -6.5 -5.5 L 6.5 0 L -6.5 5.5 Z',
        class: 'wire-arrow',
        transform: `translate(${midX} ${midY}) rotate(${angle})`
      }));
    }
  }

  function splitWireAt(wire, point) {
    const a = getTerminalPosition(wire.from);
    const b = getTerminalPosition(wire.to);
    const { proj } = window.CircuitSolver.pointToSegmentDist(point, a, b);
    const snapped = snapNode(proj);
    const spot = Math.hypot(snapped.x - proj.x, snapped.y - proj.y) < 10
      ? window.CircuitSolver.pointToSegmentDist(snapped, a, b).proj
      : proj;

    if (Math.hypot(spot.x - a.x, spot.y - a.y) < 4) return wire.from;
    if (Math.hypot(spot.x - b.x, spot.y - b.y) < 4) return wire.to;

    const id = terminalId(addJunction(spot.x, spot.y), 'a');
    state.wires = state.wires.filter((item) => item.id !== wire.id);
    state.wires.push(
      { id: `w${state.nextId++}`, from: wire.from, to: id },
      { id: `w${state.nextId++}`, from: id, to: wire.to }
    );
    invalidateSimulation();
    return id;
  }

  function renderCamera() {
    canvas.setAttribute('viewBox', `${camera.x} ${camera.y} ${camera.width} ${camera.height}`);
    const background = canvas.querySelector('.canvas-background');
    background.setAttribute('x', camera.x - camera.width * 2);
    background.setAttribute('y', camera.y - camera.height * 2);
    background.setAttribute('width', camera.width * 5);
    background.setAttribute('height', camera.height * 5);
  }

  function renderTopologicalNodes() {
    if (latestSimulation && latestSimulation.nodeRows) {
      renderNodeLabels(latestSimulation.nodeRows, true);
      return;
    }
    if (!window.CircuitSolver || !window.CircuitSolver.buildNodeNetwork) return;
    const net = window.CircuitSolver.buildNodeNetwork({
      state,
      componentById,
      terminalId,
      terminalSides,
      realComponents,
      getTerminalPosition
    });
    renderNodeLabels(net.nodeList, false);
  }

  function render() {
    renderCamera();
    renderWires();
    renderComponents();
    renderTopologicalNodes();
    updateCounts();
    if (latestSimulation) renderSimulation(latestSimulation);
  }

  function updateCounts() {
    const componentCount = realComponents().length;
    const wireCount = state.wires.length;
    byId('component-count').textContent = `${componentCount} component${componentCount === 1 ? '' : 's'} · ${wireCount} wire${wireCount === 1 ? '' : 's'}`;
  }

  function selectComponent(id) {
    state.selected = id;
    updateInspector();
    render();
  }

  function switchInspectorTab(tabName) {
    const isResults = tabName === 'results';
    byId('properties-tab').classList.toggle('active', !isResults);
    byId('results-tab').classList.toggle('active', isResults);
    byId('properties-tab').setAttribute('aria-pressed', String(!isResults));
    byId('results-tab').setAttribute('aria-pressed', String(isResults));

    if (window.innerWidth <= 720) {
      byId('properties-body').classList.toggle('hidden', isResults);
      byId('simulation-pane').classList.toggle('hidden', !isResults);
    } else {
      byId('properties-body').classList.remove('hidden');
      byId('simulation-pane').classList.remove('hidden');
    }
  }

  function updateInspector() {
    const component = componentById(state.selected);
    const wire = state.wires.find((item) => item.id === state.selected);
    const isWire = Boolean(wire);
    byId('empty-inspector').classList.toggle('hidden', Boolean(component || isWire));
    byId('component-inspector').classList.toggle('hidden', !component);
    byId('wire-inspector').classList.toggle('hidden', !wire);
    if (component || isWire) {
      switchInspectorTab('properties');
    }
    if (!component) return;
    const definition = definitions[component.type];
    byId('selected-title').textContent = definition.name;
    const selectedIcon = byId('selected-icon');
    selectedIcon.replaceChildren();
    if (component.type === 'resistor') {
      const resistorIcon = makeSvg('svg', { viewBox: '0 0 32 20', class: 'resistor-icon', 'aria-hidden': 'true' });
      resistorIcon.append(makeSvg('path', { d: 'M1 10h6l3-6 4 12 4-12 4 12 4-6h5' }));
      selectedIcon.append(resistorIcon);
    } else if (component.type === 'ground') {
      const groundIcon = makeSvg('svg', { viewBox: '0 0 24 28', class: 'ground-icon-svg', 'aria-hidden': 'true' });
      groundIcon.append(makeSvg('path', { d: 'M12 1v12M4 13h16M7 18h10M10 23h4' }));
      selectedIcon.append(groundIcon);
    } else if (isDependentType(component.type)) {
      selectedIcon.textContent = component.type.toUpperCase();
    } else {
      selectedIcon.textContent = ({ battery: '⊖', isource: 'I→', lamp: '✳', switch: '⌁', opamp: '▷' })[component.type] || '⚙';
    }
    byId('component-label').value = component.label;
    byId('value-field').classList.toggle('hidden', component.type === 'switch' || component.type === 'ground');
    byId('switch-field').classList.toggle('hidden', component.type !== 'switch');
    byId('rails-field').classList.toggle('hidden', component.type !== 'opamp');
    if (component.type === 'opamp') {
      byId('component-vcc-pos').value = component.vccPos ?? '';
      byId('component-vcc-neg').value = component.vccNeg ?? '';
    }

    const isDep = isDependentType(component.type);
    const controlField = byId('control-field');
    controlField.classList.toggle('hidden', !isDep);
    if (isDep) {
      byId('control-label').textContent = definition.dependent === 'voltage'
        ? 'Sensed Voltage Vx (Va − Vb of)'
        : 'Sensed Current Ix (a → b of)';
      const select = byId('component-control');
      select.replaceChildren();
      const candidates = realComponents().filter((c) => c.id !== component.id && c.type !== 'ground' && c.type !== 'opamp');
      if (!candidates.length) {
        const opt = document.createElement('option');
        opt.value = '';
        opt.textContent = 'Add another component first';
        select.append(opt);
      } else {
        for (const cand of candidates) {
          const opt = document.createElement('option');
          opt.value = cand.id;
          opt.textContent = `${cand.label} (${definitions[cand.type].name})`;
          select.append(opt);
        }
        if (!candidates.some((c) => c.id === component.controlId)) {
          component.controlId = candidates[0].id;
        }
        select.value = component.controlId;
      }
    }

    byId('value-label').textContent = definition.valueName;
    byId('component-value').value = component.value ?? '';
    byId('value-unit').textContent = definition.unit;
    byId('switch-toggle').classList.toggle('is-open', !component.closed);
    byId('switch-state-label').textContent = component.closed ? 'Closed' : 'Open';
    byId('property-note').textContent = component.type === 'battery'
      ? 'Terminal a is negative (−); terminal b is positive (+).'
      : component.type === 'isource'
        ? 'Independent current flows from terminal a to terminal b.'
        : component.type === 'opamp'
          ? 'Pins: top-left is the inverting input (−), bottom-left is the non-inverting input (+), right is the output. Gain of 1e9 or more is treated as an ideal op-amp (needs negative feedback). Output is referenced to ground and clips at the supply rails: it cannot go above +Vcc or below −Vcc (set both below). Use 0 V for −Vcc to model a single supply.'
        : isDep
          ? 'Terminal a is (− / entry), terminal b is (+ / exit). Select the controlling component above.'
          : component.type === 'ground'
            ? 'Connect this terminal to the circuit to provide its 0 V reference.'
            : 'Drag on the canvas to reposition. Use R or Rotate button to turn 45°.';
  }

  function setTool(tool) {
    state.tool = tool;
    state.pendingTerminal = null;
    pruneJunctions();
    ghostLayer.replaceChildren();
    clearWireTarget();
    byId('wire-instruction-text').textContent = 'Tap two grid nodes or any wire point to draw a wire';
    byId('select-tool').classList.toggle('active', tool === 'select');
    byId('wire-tool').classList.toggle('active', tool === 'wire');
    byId('wire-instruction').classList.toggle('hidden', tool !== 'wire');
    byId('canvas-section').classList.toggle('wire-mode', tool === 'wire');
    renderComponents();
  }

  function invalidateSimulation() {
    const hadSimulation = hasValidSimulation || Boolean(latestSimulation);
    latestSimulation = null;
    hasValidSimulation = false;
    byId('sim-indicator').className = 'sim-indicator';
    byId('sim-result').classList.add('hidden');
    byId('sim-message').className = 'sim-message';
    byId('sim-message').textContent = 'Circuit changed. Run the simulation to update results.';
    componentLayer.querySelectorAll('.component-symbol.accent circle').forEach((circle) => {
      circle.style.filter = '';
    });
    componentLayer.querySelectorAll('.current-flow-dot').forEach((dot) => dot.remove());
    wireLayer.querySelectorAll('.wire.current-flow').forEach((wire) => wire.classList.remove('current-flow'));
    wireLayer.querySelectorAll('.wire-arrow').forEach((arrow) => arrow.remove());
    resetGraphs();
    renderTopologicalNodes();
    if (hadSimulation) renderComponents();
  }

  function clientToSvg(clientOrEvent) {
    const clientX = clientOrEvent.clientX;
    const clientY = clientOrEvent.clientY;
    const bounds = canvas.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return { x: targetCamera.x, y: targetCamera.y };
    return {
      x: targetCamera.x + ((clientX - bounds.left) / bounds.width) * targetCamera.width,
      y: targetCamera.y + ((clientY - bounds.top) / bounds.height) * targetCamera.height
    };
  }

  function beginTwoFingerPinch() {
    const pts = [...activePointers.values()];
    if (pts.length < 2) return;
    if (state.dragging) {
      applyDraggedPosition(state.dragging);
      showSnapIndicator(null);
      state.dragging = null;
    }
    state.panning = null;
    backgroundTouch = null;
    byId('canvas-section').classList.remove('is-panning');

    const [p1, p2] = pts;
    const dist = Math.max(10, Math.hypot(p2.clientX - p1.clientX, p2.clientY - p1.clientY));
    const midClientX = (p1.clientX + p2.clientX) / 2;
    const midClientY = (p1.clientY + p2.clientY) / 2;
    const anchorSvg = clientToSvg({ clientX: midClientX, clientY: midClientY });

    pinchState = {
      startDist: dist,
      startWidth: targetCamera.width,
      startHeight: targetCamera.height,
      anchorSvg
    };
  }

  function onComponentPointerDown(event) {
    if (event.pointerType === 'touch') {
      activePointers.set(event.pointerId, { clientX: event.clientX, clientY: event.clientY });
      if (activePointers.size >= 2) {
        beginTwoFingerPinch();
        return;
      }
    }

    if (state.tool !== 'select' || (event.pointerType !== 'touch' && event.button !== 0) || spacePressed) return;
    const group = event.currentTarget;
    const component = componentById(group.dataset.id);
    if (!component) return;
    event.stopPropagation();
    try { canvas.setPointerCapture(event.pointerId); } catch (_) {}
    const point = clientToSvg(event);
    state.dragging = {
      id: component.id,
      pointerId: event.pointerId,
      snapBefore: captureSnapshot(),
      dx: component.x - point.x,
      dy: component.y - point.y,
      targetX: component.x,
      targetY: component.y,
      snapPoint: null,
      framePending: false,
      moved: false
    };
    selectComponent(component.id);
  }

  function applyDraggedPosition(dragging) {
    const component = componentById(dragging.id);
    if (!component) return;
    showSnapIndicator(dragging.snapPoint);
    if (component.x === dragging.targetX && component.y === dragging.targetY) return;
    if (!dragging.moved) invalidateSimulation();
    dragging.moved = true;
    component.x = dragging.targetX;
    component.y = dragging.targetY;
    updateDraggedComponent(component);
  }

  function updateDraggedComponent(component) {
    const group = componentLayer.querySelector(`[data-id="${component.id}"]`);
    if (group) group.setAttribute('transform', `translate(${component.x} ${component.y}) rotate(${component.rotation})`);
    for (const side of terminalSides(component)) {
      const id = terminalId(component, side);
      const point = getTerminalPosition(id);
      connectionLayer.querySelectorAll(`[data-terminal="${id}"]`).forEach((el) => {
        if (point) {
          el.setAttribute('cx', point.x);
          el.setAttribute('cy', point.y);
        }
      });
    }
    state.wires.forEach((wire) => {
      if (!wire.from.startsWith(`${component.id}:`) && !wire.to.startsWith(`${component.id}:`)) return;
      const start = getTerminalPosition(wire.from);
      const end = getTerminalPosition(wire.to);
      if (!start || !end) return;
      const path = routePath(start, end);
      wireRoutes.delete(wire.id);
      wireLayer.querySelectorAll(`[data-wire="${wire.id}"]`).forEach((wirePath) => wirePath.setAttribute('d', path));
    });
    renderJoints();
    renderWireArrows();
    renderTopologicalNodes();
  }

  canvas.addEventListener('pointerdown', (event) => {
    if (event.pointerType === 'touch') {
      activePointers.set(event.pointerId, { clientX: event.clientX, clientY: event.clientY });
      if (activePointers.size >= 2) {
        beginTwoFingerPinch();
        return;
      }

      const isBackground = event.target.classList.contains('canvas-background') || event.target === canvas;
      if (isBackground) {
        try { canvas.setPointerCapture(event.pointerId); } catch (_) {}
        backgroundTouch = {
          pointerId: event.pointerId,
          startClientX: event.clientX,
          startClientY: event.clientY,
          startCamX: targetCamera.x,
          startCamY: targetCamera.y,
          isPanning: false
        };
      }
      return;
    }

    if (event.button !== 1 && event.button !== 2 && !spacePressed) return;
    event.preventDefault();
    try { canvas.setPointerCapture(event.pointerId); } catch (_) {}
    byId('canvas-section').classList.add('is-panning');
    state.panning = {
      pointerId: event.pointerId,
      clientX: event.clientX,
      clientY: event.clientY,
      x: targetCamera.x,
      y: targetCamera.y
    };
  });

  canvas.addEventListener('pointermove', (event) => {
    if (activePointers.has(event.pointerId)) {
      activePointers.set(event.pointerId, { clientX: event.clientX, clientY: event.clientY });
    }

    if (pinchState && activePointers.size >= 2) {
      const [p1, p2] = [...activePointers.values()];
      const dist = Math.max(10, Math.hypot(p2.clientX - p1.clientX, p2.clientY - p1.clientY));
      const midClientX = (p1.clientX + p2.clientX) / 2;
      const midClientY = (p1.clientY + p2.clientY) / 2;
      const bounds = canvas.getBoundingClientRect();
      if (!bounds.width || !bounds.height) return;

      const aspect = bounds.height / bounds.width;
      const scaleFactor = pinchState.startDist / dist;
      const newWidth = Math.max(360, Math.min(2600, pinchState.startWidth * scaleFactor));
      const newHeight = newWidth * aspect;

      const xRatio = (midClientX - bounds.left) / bounds.width;
      const yRatio = (midClientY - bounds.top) / bounds.height;

      targetCamera.width = newWidth;
      targetCamera.height = newHeight;
      targetCamera.x = pinchState.anchorSvg.x - xRatio * newWidth;
      targetCamera.y = pinchState.anchorSvg.y - yRatio * newHeight;

      document.querySelector('.zoom-label').textContent = `${Math.round((1000 / newWidth) * 100)}%`;
      scheduleCameraRender(true);
      return;
    }

    if (backgroundTouch && backgroundTouch.pointerId === event.pointerId) {
      const dx = event.clientX - backgroundTouch.startClientX;
      const dy = event.clientY - backgroundTouch.startClientY;
      if (!backgroundTouch.isPanning && Math.hypot(dx, dy) > 5) {
        backgroundTouch.isPanning = true;
        byId('canvas-section').classList.add('is-panning');
      }
      if (backgroundTouch.isPanning) {
        const bounds = canvas.getBoundingClientRect();
        if (bounds.width && bounds.height) {
          targetCamera.x = backgroundTouch.startCamX - (dx * targetCamera.width) / bounds.width;
          targetCamera.y = backgroundTouch.startCamY - (dy * targetCamera.height) / bounds.height;
          scheduleCameraRender(true);
        }
      }
      return;
    }

    if (state.panning && state.panning.pointerId === event.pointerId) {
      const bounds = canvas.getBoundingClientRect();
      if (bounds.width && bounds.height) {
        targetCamera.x = state.panning.x - (event.clientX - state.panning.clientX) * targetCamera.width / bounds.width;
        targetCamera.y = state.panning.y - (event.clientY - state.panning.clientY) * targetCamera.height / bounds.height;
        scheduleCameraRender(true);
      }
      return;
    }

    if (state.tool === 'wire' && !state.pendingTerminal) {
      const hoveredEl = document.elementFromPoint(event.clientX, event.clientY);
      const hoveredTerminal = hoveredEl?.closest('.terminal, .terminal-hit');
      if (hoveredTerminal) {
        const node = getTerminalPosition(hoveredTerminal.dataset.terminal);
        if (node) {
          ghostLayer.replaceChildren(makeSvg('circle', { cx: node.x, cy: node.y, r: 5.5, class: 'wire-preview-end' }));
          return;
        }
      }
      const svgPt = clientToSvg(event);
      const wireHit = findClosestWirePoint(svgPt, 14);
      const node = wireHit ? wireHit.point : snapNode(svgPt);
      ghostLayer.replaceChildren(makeSvg('circle', { cx: node.x, cy: node.y, r: 5, class: 'wire-preview-end' }));
      return;
    }
    if (state.tool === 'wire' && state.pendingTerminal) {
      const hoveredEl = document.elementFromPoint(event.clientX, event.clientY);
      const hovered = hoveredEl?.closest('.terminal, .terminal-hit');
      clearWireTarget();
      const targetId = hovered?.dataset.terminal;
      const target = targetId && targetId !== state.pendingTerminal ? getTerminalPosition(targetId) : null;
      if (target) {
        const visTerminal = connectionLayer.querySelector(`.terminal[data-terminal="${targetId}"]`);
        if (visTerminal) {
          visTerminal.classList.add('target');
          state.wireTarget = visTerminal;
        }
        renderWirePreview(target);
        return;
      }
      const svgPt = clientToSvg(event);
      const wireHit = findClosestWirePoint(svgPt, 14);
      renderWirePreview(wireHit ? wireHit.point : snapNode(svgPt));
      return;
    }

    if (!state.dragging || state.dragging.pointerId !== event.pointerId) return;
    const point = clientToSvg(event);
    const dragging = state.dragging;
    const rawCenter = { x: point.x + dragging.dx, y: point.y + dragging.dy };
    const comp = componentById(dragging.id);
    if (!comp) return;
    const { center, snapPoint } = findComponentSnapCenter(comp, rawCenter);
    dragging.targetX = center.x;
    dragging.targetY = center.y;
    dragging.snapPoint = snapPoint;
    if (!dragging.framePending) {
      dragging.framePending = true;
      requestAnimationFrame(() => {
        if (state.dragging !== dragging) return;
        dragging.framePending = false;
        applyDraggedPosition(dragging);
      });
    }
  });

  function finishPointerAction(event) {
    activePointers.delete(event.pointerId);
    if (activePointers.size < 2) {
      pinchState = null;
    }

    if (backgroundTouch && backgroundTouch.pointerId === event.pointerId) {
      const wasPanning = backgroundTouch.isPanning;
      const tapClientX = backgroundTouch.startClientX;
      const tapClientY = backgroundTouch.startClientY;
      backgroundTouch = null;
      byId('canvas-section').classList.remove('is-panning');

      if (!wasPanning && event.type === 'pointerup') {
        if (state.tool === 'wire') {
          const svgPt = clientToSvg({ clientX: tapClientX, clientY: tapClientY });
          const wireHit = findClosestWirePoint(svgPt, 14);
          if (wireHit) {
            pushHistory();
            const id = splitWireAt(wireHit.wire, wireHit.point);
            render();
            wireNodeClick(id);
          } else {
            const snapBefore = captureSnapshot();
            const id = nodeTerminalAt(snapNode(svgPt));
            if (state.components.some((c) => c.id === id.split(':')[0] && c.type === 'junction')) {
              pushHistory(snapBefore);
            }
            render();
            wireNodeClick(id);
          }
        } else {
          state.selected = null;
          updateInspector();
          render();
        }
      }
    }

    if (state.dragging && state.dragging.pointerId === event.pointerId) {
      const dragging = state.dragging;
      applyDraggedPosition(dragging);
      showSnapIndicator(null);
      const component = componentById(dragging.id);
      if (dragging.moved) {
        if (component) attachComponentToWires(component);
        if (dragging.snapBefore) pushHistory(dragging.snapBefore);
        render();
      }
      state.dragging = null;
    }
    if (state.panning && state.panning.pointerId === event.pointerId) {
      state.panning = null;
      byId('canvas-section').classList.remove('is-panning');
    }
  }

  canvas.addEventListener('pointerup', finishPointerAction);
  canvas.addEventListener('pointercancel', finishPointerAction);
  canvas.addEventListener('pointerleave', clearWireTarget);
  canvas.addEventListener('contextmenu', (event) => event.preventDefault());

  canvas.addEventListener('wheel', (event) => {
    event.preventDefault();
    const pointer = clientToSvg(event);
    const normalizedDelta = event.deltaMode === 1
      ? event.deltaY * 28
      : event.deltaMode === 2
        ? event.deltaY * 320
        : event.deltaY;
    const clampedDelta = Math.max(-140, Math.min(140, normalizedDelta));
    const scaleFactor = Math.exp(clampedDelta * 0.0014);
    zoomAroundSvgPoint(pointer, scaleFactor, false);
  }, { passive: false });

  function onTerminalClick(event, forcedTid) {
    event.stopPropagation();
    const id = forcedTid || event.currentTarget.dataset.terminal;
    if (state.tool !== 'wire') {
      const component = componentById(id.split(':')[0]);
      if (component && component.type !== 'junction') selectComponent(component.id);
      return;
    }
    wireNodeClick(id);
  }

  canvas.addEventListener('click', (event) => {
    if (event.pointerType === 'touch') return;
    if (state.tool === 'wire' && !event.target.closest('.terminal, .terminal-hit, .component, .wire-hit')) {
      const svgPt = clientToSvg(event);
      const wireHit = findClosestWirePoint(svgPt, 14);
      if (wireHit) {
        pushHistory();
        const id = splitWireAt(wireHit.wire, wireHit.point);
        render();
        wireNodeClick(id);
        return;
      }
      const snapBefore = captureSnapshot();
      const id = nodeTerminalAt(snapNode(svgPt));
      if (state.components.some((c) => c.id === id.split(':')[0] && c.type === 'junction')) {
        pushHistory(snapBefore);
      }
      render();
      wireNodeClick(id);
      return;
    }
    if (event.target.closest('.component, .terminal, .terminal-hit, .wire, .wire-hit')) return;
    state.selected = null;
    updateInspector();
    render();
  });

  function isSpawnSpotClear(type, cx, cy) {
    const halfSpanX = type === 'ground' ? 36 : (definitions[type].terminals + 24);
    const halfSpanY = type === 'ground' ? 42 : 46;
    const box = {
      left: cx - halfSpanX,
      right: cx + halfSpanX,
      top: cy - halfSpanY,
      bottom: cy + halfSpanY
    };

    for (const other of state.components) {
      if (other.type === 'junction') {
        if (other.x >= box.left && other.x <= box.right && other.y >= box.top && other.y <= box.bottom) {
          return false;
        }
        continue;
      }
      const sinR = Math.abs(Math.sin(other.rotation * Math.PI / 180));
      const cosR = Math.abs(Math.cos(other.rotation * Math.PI / 180));
      const baseHalfW = other.type === 'ground' ? 32 : (definitions[other.type].terminals + 20);
      const baseHalfH = other.type === 'ground' ? 38 : 44;
      const oHalfW = baseHalfW * cosR + baseHalfH * sinR;
      const oHalfH = baseHalfW * sinR + baseHalfH * cosR;

      if (!(box.right < other.x - oHalfW ||
            box.left > other.x + oHalfW ||
            box.bottom < other.y - oHalfH ||
            box.top > other.y + oHalfH)) {
        return false;
      }
    }

    const centerPt = { x: cx, y: cy };
    const termA = getTerminalPositionFor({ type, rotation: 0 }, 'a', cx, cy);
    const termB = getTerminalPositionFor({ type, rotation: 0 }, 'b', cx, cy);
    const checkPts = type === 'ground'
      ? [centerPt, termA]
      : type === 'opamp'
        ? [centerPt, termA, termB, getTerminalPositionFor({ type, rotation: 0 }, 'c', cx, cy)]
        : [centerPt, termA, termB];

    for (const wire of state.wires) {
      const pA = getTerminalPosition(wire.from);
      const pB = getTerminalPosition(wire.to);
      if (!pA || !pB) continue;
      for (const pt of checkPts) {
        const { dist } = window.CircuitSolver.pointToSegmentDist(pt, pA, pB);
        if (dist < 28) return false;
      }
    }

    return true;
  }

  function findVisibleEmptySpawnSpot(type) {
    const marginX = type === 'ground' ? 48 : (definitions[type].terminals + 36);
    const marginY = 56;

    const minX = targetCamera.x + marginX;
    const maxX = targetCamera.x + targetCamera.width - marginX;
    const minY = targetCamera.y + marginY;
    const maxY = targetCamera.y + targetCamera.height - marginY;

    const center = snapNode({
      x: targetCamera.x + targetCamera.width / 2,
      y: targetCamera.y + targetCamera.height / 2
    });

    const candidates = [];
    const startX = Math.ceil(minX / GRID) * GRID;
    const endX = Math.floor(maxX / GRID) * GRID;
    const startY = Math.ceil(minY / GRID) * GRID;
    const endY = Math.floor(maxY / GRID) * GRID;

    for (let gx = startX; gx <= endX; gx += GRID) {
      for (let gy = startY; gy <= endY; gy += GRID) {
        const dist = Math.hypot(gx - center.x, gy - center.y);
        candidates.push({ x: gx, y: gy, dist });
      }
    }

    candidates.sort((a, b) => a.dist - b.dist);

    for (const pt of candidates) {
      if (isSpawnSpotClear(type, pt.x, pt.y)) {
        return { x: pt.x, y: pt.y };
      }
    }

    const comps = realComponents();
    if (comps.length) {
      const maxCircuitY = Math.max(...comps.map((c) => c.y));
      return snapNode({ x: center.x, y: maxCircuitY + 96 });
    }
    return center;
  }

  function addFromButton(type) {
    setTool('select');
    const spot = findVisibleEmptySpawnSpot(type);
    const comp = addComponent(type, spot.x, spot.y, 0, {}, true);
    render();
    invalidateSimulation();
    showToast(`Added ${definitions[type].name} (${comp.label})`);
  }

  document.querySelectorAll('[data-add]').forEach((button) => {
    button.addEventListener('click', () => addFromButton(button.dataset.add));
  });
  byId('select-tool').addEventListener('click', () => setTool('select'));
  byId('wire-tool').addEventListener('click', () => setTool('wire'));
  byId('cancel-wire').addEventListener('click', () => setTool('select'));

  byId('undo-button').addEventListener('click', undo);
  byId('redo-button').addEventListener('click', redo);

  byId('zoom-in-button').addEventListener('click', () => {
    zoomAroundSvgPoint({ x: targetCamera.x + targetCamera.width / 2, y: targetCamera.y + targetCamera.height / 2 }, 0.82, false);
  });
  byId('zoom-out-button').addEventListener('click', () => {
    zoomAroundSvgPoint({ x: targetCamera.x + targetCamera.width / 2, y: targetCamera.y + targetCamera.height / 2 }, 1.22, false);
  });
  byId('zoom-reset-label').addEventListener('click', () => {
    const bounds = canvas.getBoundingClientRect();
    const aspect = (bounds.width && bounds.height) ? (bounds.height / bounds.width) : 0.65;
    const cx = targetCamera.x + targetCamera.width / 2;
    const cy = targetCamera.y + targetCamera.height / 2;
    targetCamera.width = 1000;
    targetCamera.height = 1000 * aspect;
    targetCamera.x = cx - targetCamera.width / 2;
    targetCamera.y = cy - targetCamera.height / 2;
    document.querySelector('.zoom-label').textContent = '100%';
    scheduleCameraRender(false);
  });
  byId('zoom-fit-button').addEventListener('click', fitCircuitInView);

  function rotateSelected() {
    const component = componentById(state.selected);
    if (!component) {
      showToast('Select a component first to rotate.');
      return;
    }
    pushHistory();
    component.rotation = (component.rotation + 45) % 360;
    attachComponentToWires(component);
    render();
    invalidateSimulation();
  }

  function deleteSelected() {
    if (!state.selected) {
      showToast('Select a component or wire first to delete.');
      return;
    }
    pushHistory();
    if (state.selected.startsWith('w')) {
      state.wires = state.wires.filter((wire) => wire.id !== state.selected);
    } else {
      state.components = state.components.filter((component) => component.id !== state.selected);
      state.wires = state.wires.filter((wire) => !wire.from.startsWith(`${state.selected}:`) && !wire.to.startsWith(`${state.selected}:`));
    }
    state.selected = null;
    pruneJunctions();
    updateInspector();
    render();
    invalidateSimulation();
  }

  byId('rotate-button').addEventListener('click', rotateSelected);
  byId('delete-button').addEventListener('click', deleteSelected);
  byId('inspector-delete').addEventListener('click', deleteSelected);
  byId('wire-delete').addEventListener('click', deleteSelected);

  byId('switch-toggle').addEventListener('click', () => {
    const component = componentById(state.selected);
    if (!component || component.type !== 'switch') return;
    pushHistory();
    component.closed = !component.closed;
    render();
    updateInspector();
    invalidateSimulation();
  });

  byId('component-label').addEventListener('focus', (event) => {
    event.target.dataset.snapBefore = captureSnapshot();
  });
  byId('component-label').addEventListener('input', (event) => {
    const component = componentById(state.selected);
    if (!component) return;
    component.label = event.target.value || definitions[component.type].label;
    render();
  });
  byId('component-label').addEventListener('change', (event) => {
    if (event.target.dataset.snapBefore) pushHistory(event.target.dataset.snapBefore);
    invalidateSimulation();
  });

  byId('component-control').addEventListener('change', (event) => {
    const component = componentById(state.selected);
    if (!component || !isDependentType(component.type)) return;
    pushHistory();
    component.controlId = event.target.value;
    render();
    invalidateSimulation();
  });

  byId('component-value').addEventListener('change', (event) => {
    const component = componentById(state.selected);
    if (!component) return;
    const value = Number(event.target.value);
    const allowNegativeOrZero = isSourceType(component.type);
    if (!Number.isFinite(value) || (!allowNegativeOrZero && value <= 0)) {
      event.target.value = component.value;
      showToast(allowNegativeOrZero ? 'Enter a valid numeric value.' : 'Enter a value greater than zero.');
      return;
    }
    pushHistory();
    component.value = value;
    render();
    invalidateSimulation();
  });

  function bindRailInput(inputId, key) {
    const input = byId(inputId);
    input.addEventListener('change', (event) => {
      const component = componentById(state.selected);
      if (!component || component.type !== 'opamp') return;
      const value = Number(event.target.value);
      const other = key === 'vccPos' ? component.vccNeg : component.vccPos;
      const valid = Number.isFinite(value) && event.target.value.trim() !== ''
        && (key === 'vccPos' ? value > other : value < other);
      if (!valid) {
        event.target.value = component[key] ?? '';
        showToast(key === 'vccPos' ? '+Vcc must be a number greater than −Vcc.' : '−Vcc must be a number less than +Vcc.');
        return;
      }
      pushHistory();
      component[key] = value;
      render();
      invalidateSimulation();
    });
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') event.target.blur();
    });
  }
  bindRailInput('component-vcc-pos', 'vccPos');
  bindRailInput('component-vcc-neg', 'vccNeg');

  document.addEventListener('keydown', (event) => {
    const target = event.target;
    const isControl = target instanceof Element && target.closest('button, input, textarea, select, [contenteditable="true"]');
    if ((event.metaKey || event.ctrlKey) && !isControl) {
      if (event.key.toLowerCase() === 'z' && !event.shiftKey) {
        event.preventDefault();
        undo();
        return;
      }
      if ((event.key.toLowerCase() === 'z' && event.shiftKey) || event.key.toLowerCase() === 'y') {
        event.preventDefault();
        redo();
        return;
      }
    }
    if (event.code === 'Space' && !isControl) {
      event.preventDefault();
      spacePressed = true;
      return;
    }
    if (isControl) {
      if (event.key === 'Escape' && target.matches('input, textarea')) target.blur();
      return;
    }
    if (event.key === 'Escape') setTool('select');
    if (event.key === 'Delete' || event.key === 'Backspace') deleteSelected();
    if (event.key.toLowerCase() === 'r' && !event.metaKey && !event.ctrlKey) {
      if (state.selected) rotateSelected();
      else addFromButton('resistor');
    }
    if (event.key.toLowerCase() === 'v') setTool('select');
    if (event.key.toLowerCase() === 'w') setTool('wire');
    if (event.key.toLowerCase() === 'b') addFromButton('battery');
    if (event.key.toLowerCase() === 'i') addFromButton('isource');
    if (event.key.toLowerCase() === 'l') addFromButton('lamp');
    if (event.key.toLowerCase() === 's') addFromButton('switch');
    if (event.key.toLowerCase() === 'g') addFromButton('ground');
    if (event.key.toLowerCase() === 'o') addFromButton('opamp');
    if (event.key === '1') addFromButton('vcvs');
    if (event.key === '2') addFromButton('ccvs');
    if (event.key === '3') addFromButton('vccs');
    if (event.key === '4') addFromButton('cccs');
  });
  document.addEventListener('keyup', (event) => {
    if (event.code === 'Space') spacePressed = false;
  });
  window.addEventListener('blur', () => { spacePressed = false; });

  function formatNumber(value) {
    if (!Number.isFinite(value)) return '∞';
    return Number(value.toPrecision(6)).toString();
  }
  function formatVoltage(value) {
    if (value === null) return 'Undetermined';
    return `${formatNumber(Math.abs(value) < 1e-9 ? 0 : Number(value.toPrecision(5)))} V`;
  }
  function formatCurrent(amps) {
    if (amps >= 1) return `${formatNumber(amps)} A`;
    if (amps >= 0.001) return `${formatNumber(amps * 1000)} mA`;
    return `${formatNumber(amps * 1e6)} μA`;
  }
  function formatSignedCurrent(amps) {
    if (amps === null) return 'Undetermined';
    return `${amps < 0 ? '−' : ''}${formatCurrent(Math.abs(amps))}`;
  }
  function formatPower(watts) {
    if (watts === null || !Number.isFinite(watts)) return 'Undetermined';
    if (watts >= 1) return `${formatNumber(watts)} W`;
    if (watts >= 0.001) return `${formatNumber(watts * 1000)} mW`;
    return `${formatNumber(watts * 1e6)} μW`;
  }

  function renderAnalysisRows(elementId, rows, getLabel, getValue) {
    const list = byId(elementId);
    list.replaceChildren();
    for (const row of rows) {
      const wrapper = document.createElement('div');
      const label = document.createElement('dt');
      const value = document.createElement('dd');
      label.textContent = getLabel(row);
      value.textContent = getValue(row);
      wrapper.append(label, value);
      list.append(wrapper);
    }
  }

  function renderNodeLabels(rows, includeVoltage = false) {
    const layer = byId('node-label-layer');
    layer.replaceChildren();
    const placedBoxes = [];

    for (const node of rows) {
      let point = null;
      for (const tid of node.terminals) {
        const comp = componentById(tid.split(':')[0]);
        if (comp && comp.type === 'junction') {
          point = getTerminalPosition(tid);
          break;
        }
      }
      if (!point) point = getTerminalPosition(node.terminals[0]);
      if (!point) continue;

      const labelText = includeVoltage && node.voltage !== undefined
        ? `${node.name} · ${formatVoltage(node.voltage)}`
        : node.name;
      const width = Math.max(34, labelText.length * 6.4 + 12);
      const height = 18;
      const gap = 22;

      const candidates = [
        { dx: 0, dy: -gap },
        { dx: width * 0.65 + 10, dy: -gap * 0.75 },
        { dx: -(width * 0.65 + 10), dy: -gap * 0.75 },
        { dx: 0, dy: gap },
        { dx: width * 0.65 + 10, dy: gap * 0.75 },
        { dx: -(width * 0.65 + 10), dy: gap * 0.75 }
      ];

      let chosen = candidates[0];
      for (const cand of candidates) {
        const cx = point.x + cand.dx;
        const cy = point.y + cand.dy;
        const box = {
          left: cx - width / 2 - 4,
          right: cx + width / 2 + 4,
          top: cy - height / 2 - 4,
          bottom: cy + height / 2 + 4
        };
        const overlaps = placedBoxes.some((b) =>
          !(box.right < b.left || box.left > b.right || box.bottom < b.top || box.top > b.bottom)
        );
        if (!overlaps) {
          chosen = cand;
          break;
        }
      }

      const x = point.x + chosen.dx;
      const y = point.y + chosen.dy;
      placedBoxes.push({
        left: x - width / 2,
        right: x + width / 2,
        top: y - height / 2,
        bottom: y + height / 2
      });

      const angle = Math.atan2(y - point.y, x - point.x);
      const lineStart = { x: point.x + Math.cos(angle) * 6, y: point.y + Math.sin(angle) * 6 };
      const lineEnd = { x: x - Math.cos(angle) * (height * 0.45), y: y - Math.sin(angle) * (height * 0.45) };

      const label = makeSvg('g', { class: `node-label${node.isGround ? ' is-ground' : ''}` });
      label.append(makeSvg('line', {
        x1: lineStart.x,
        y1: lineStart.y,
        x2: lineEnd.x,
        y2: lineEnd.y,
        stroke: node.isGround ? 'var(--gold)' : 'var(--mint)',
        'stroke-width': 1,
        'stroke-dasharray': '2 2',
        opacity: 0.75
      }));

      const badge = makeSvg('g', { transform: `translate(${x} ${y})` });
      badge.append(makeSvg('rect', {
        x: -width / 2,
        y: -height / 2,
        width,
        height,
        rx: 4
      }));
      const text = makeSvg('text', { x: 0, y: 3.5 });
      text.textContent = labelText;
      const title = makeSvg('title');
      title.textContent = includeVoltage && node.voltage !== undefined
        ? `${node.name}: ${formatVoltage(node.voltage)} · ${node.members.join(', ')}`
        : `${node.name}: ${node.members.join(', ')}`;
      badge.append(text, title);
      label.append(badge);
      layer.append(label);
    }
  }

  function resetGraphs() {
    byId('voltage-line-layer').replaceChildren();
    byId('voltage-line-graph').classList.add('hidden');
    byId('line-graph-empty').classList.remove('hidden');
    byId('line-graph-empty').textContent = 'Run the simulation to plot the voltage line graph.';
    byId('line-graph-caption').classList.add('hidden');

    byId('current-graph-layer').replaceChildren();
    byId('current-graph').classList.add('hidden');
    byId('graph-empty').classList.remove('hidden');
    byId('graph-empty').textContent = 'Run the simulation to plot component currents.';
    byId('current-graph-caption').classList.add('hidden');
  }

  function renderVoltageLineGraph(nodeRows) {
    const graph = byId('voltage-line-graph');
    const layer = byId('voltage-line-layer');
    const empty = byId('line-graph-empty');
    layer.replaceChildren();

    const validNodes = (nodeRows || []).filter((n) => n.voltage !== null && Number.isFinite(n.voltage));
    if (!validNodes.length) {
      graph.classList.add('hidden');
      empty.classList.remove('hidden');
      empty.textContent = 'Run the simulation to plot node voltages.';
      byId('line-graph-caption').classList.add('hidden');
      return;
    }

    const minV = Math.min(0, ...validNodes.map((n) => n.voltage));
    const maxV = Math.max(0, ...validNodes.map((n) => n.voltage));
    const spanV = Math.max(1e-6, maxV - minV);

    const left = 40;
    const right = 266;
    const top = 16;
    const bottom = 98;
    const width = right - left;
    const height = bottom - top;

    for (let tick = 0; tick <= 3; tick++) {
      const ratio = tick / 3;
      const y = bottom - ratio * height;
      layer.append(makeSvg('line', {
        x1: left, y1: y, x2: right, y2: y,
        class: tick === 0 ? 'graph-axis' : 'graph-grid'
      }));
      if (tick === 0 || tick === 3) {
        const label = makeSvg('text', { x: left - 5, y: y + 3, class: 'graph-scale-label' });
        label.textContent = formatVoltage(minV + spanV * ratio);
        layer.append(label);
      }
    }

    const points = validNodes.map((node, index) => {
      const x = validNodes.length === 1
        ? left + width / 2
        : left + (index / (validNodes.length - 1)) * width;
      const y = bottom - ((node.voltage - minV) / spanV) * height;
      return { x, y, node };
    });

    const zeroY = bottom - ((0 - minV) / spanV) * height;
    if (points.length >= 2) {
      const polyPts = [
        `${points[0].x},${zeroY}`,
        ...points.map((p) => `${p.x},${p.y}`),
        `${points[points.length - 1].x},${zeroY}`
      ].join(' ');
      layer.append(makeSvg('polygon', { points: polyPts, class: 'line-graph-area' }));

      const d = points.map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${p.x} ${p.y}`).join(' ');
      layer.append(makeSvg('path', { d, class: 'line-graph-path' }));
    }

    points.forEach((pt) => {
      const dot = makeSvg('circle', { cx: pt.x, cy: pt.y, r: 3.4, class: 'line-graph-dot' });
      const title = makeSvg('title');
      title.textContent = `${pt.node.name}: ${formatVoltage(pt.node.voltage)}`;
      dot.append(title);
      layer.append(dot);

      const valTxt = makeSvg('text', { x: pt.x, y: Math.max(10, pt.y - 6), class: 'line-graph-val' });
      valTxt.textContent = `${formatNumber(pt.node.voltage)}V`;
      layer.append(valTxt);

      const nameTxt = makeSvg('text', { x: pt.x, y: 115, class: 'graph-component-label' });
      nameTxt.textContent = pt.node.name;
      layer.append(nameTxt);
    });

    graph.classList.remove('hidden');
    empty.classList.add('hidden');
    byId('line-graph-caption').classList.remove('hidden');
  }

  function renderCurrentGraph(branchRows) {
    const graph = byId('current-graph');
    const layer = byId('current-graph-layer');
    const empty = byId('graph-empty');
    layer.replaceChildren();
    if (!branchRows.length) {
      graph.classList.add('hidden');
      empty.classList.remove('hidden');
      empty.textContent = 'Add components to plot branch currents.';
      byId('current-graph-caption').classList.add('hidden');
      return;
    }

    const knownCurrents = branchRows
      .map((branch) => branch.current === null ? null : Math.abs(branch.current))
      .filter((current) => current !== null && Number.isFinite(current));
    const maximum = Math.max(0, ...knownCurrents);
    const scale = maximum || 1;
    const left = 38;
    const right = 272;
    const top = 12;
    const bottom = 105;
    const height = bottom - top;
    const width = right - left;

    for (let tick = 0; tick <= 4; tick++) {
      const ratio = tick / 4;
      const y = bottom - ratio * height;
      layer.append(makeSvg('line', {
        x1: left, y1: y, x2: right, y2: y,
        class: tick === 0 ? 'graph-axis' : 'graph-grid'
      }));
      if (tick === 0 || tick === 4) {
        const label = makeSvg('text', { x: left - 5, y: y + 3, class: 'graph-scale-label' });
        label.textContent = formatCurrent(maximum * ratio);
        layer.append(label);
      }
    }

    const slot = width / branchRows.length;
    const barWidth = Math.max(3, Math.min(24, slot * 0.58));
    const labelStride = Math.max(1, Math.ceil(branchRows.length / 10));
    branchRows.forEach((branch, index) => {
      const x = left + slot * (index + 0.5);
      const value = branch.current === null ? null : Math.abs(branch.current);
      const barHeight = value === null ? 3 : Math.max(value > 0 ? 2 : 1, value / scale * height);
      const bar = makeSvg('rect', {
        x: x - barWidth / 2,
        y: bottom - barHeight,
        width: barWidth,
        height: barHeight,
        rx: 2,
        class: `graph-bar${branch.current === null ? ' unknown' : branch.current < 0 ? ' negative' : ''}`
      });
      const title = makeSvg('title');
      title.textContent = `${branch.label}: ${formatSignedCurrent(branch.current)}`;
      bar.append(title);
      layer.append(bar);
      if (index % labelStride === 0 || index === branchRows.length - 1) {
        const label = makeSvg('text', { x, y: 120, class: 'graph-component-label' });
        label.textContent = branch.label;
        layer.append(label);
      }
    });

    const hasUnknown = branchRows.some((branch) => branch.current === null);
    const description = hasUnknown
      ? 'Some ideal-branch currents are undetermined.'
      : `Peak current is ${formatCurrent(maximum)}.`;
    graph.setAttribute('aria-label', `Branch current magnitudes for ${branchRows.length} components. ${description}`);
    graph.classList.remove('hidden');
    empty.classList.add('hidden');
    byId('current-graph-caption').classList.remove('hidden');
  }

  function runSimulation() {
    try {
      const result = window.CircuitSolver.simulateCircuit({
        state,
        componentById,
        terminalId,
        terminalSides,
        realComponents,
        getTerminalPosition
      });
      latestSimulation = result;
      hasValidSimulation = true;
      renderNodeLabels(result.nodeRows, true);
      renderComponents();
      byId('result-voltage').textContent = result.sourceVoltages.length
        ? result.sourceVoltages.map((source) => `${source.label}: ${formatNumber(source.value)} ${source.unit}`).join(' · ')
        : 'Dependent / passive';
      byId('result-current').textContent = result.current === null ? 'Undetermined' : formatCurrent(result.current);
      byId('result-power').textContent = result.totalPower === null ? 'Undetermined' : formatPower(result.totalPower);
      byId('result-resistance').textContent = result.equivalentResistance === null ? '—' : `${formatNumber(result.equivalentResistance)} Ω`;
      renderAnalysisRows('node-results', result.nodeRows,
        (node) => `${node.name} (${node.members.join(', ')})`,
        (node) => formatVoltage(node.voltage));
      result.nodeRows.forEach((node, index) => {
        byId('node-results').children[index]?.setAttribute('title', node.members.join(', '));
      });
      renderAnalysisRows('branch-results', result.branchRows,
        (branch) => `${branch.label} · ${definitions[branch.type].name}${branch.saturated ? (branch.saturated === 'hi' ? ' · saturated at +Vcc' : ' · saturated at −Vcc') : ''}`,
        (branch) => formatSignedCurrent(branch.current));
      renderVoltageLineGraph(result.nodeRows);
      renderCurrentGraph(result.branchRows);
      byId('sim-result').classList.remove('hidden');
      byId('sim-indicator').className = 'sim-indicator running';
      byId('sim-message').className = 'sim-message success';
      const hasIndeterminateCurrent = result.branchRows.some((branch) => branch.current === null);
      const saturatedAmps = result.branchRows.filter((branch) => branch.saturated);
      byId('sim-message').textContent = saturatedAmps.length
        ? `Solved. ${saturatedAmps.map((b) => `${b.label} is saturated at ${b.saturated === 'hi' ? '+Vcc' : '\u2212Vcc'} (${formatNumber(b.voltage)} V)`).join('; ')}. Its output is clipped, so the gain no longer applies.`
        : hasIndeterminateCurrent
        ? 'Solved. Some ideal-branch currents are not uniquely determined; see the branch list.'
        : `Solved successfully. ${result.current > 0 ? 'Current is flowing through one or more branches.' : 'No current is flowing.'}`;
      renderSimulation(result);
      switchInspectorTab('results');
      return true;
    } catch (error) {
      latestSimulation = null;
      hasValidSimulation = false;
      renderTopologicalNodes();
      renderComponents();
      resetGraphs();
      byId('sim-result').classList.add('hidden');
      byId('sim-indicator').className = 'sim-indicator error';
      byId('sim-message').className = 'sim-message error';
      byId('sim-message').textContent = error.message;
      switchInspectorTab('results');
      showToast(error.message);
      return false;
    }
  }

  byId('simulate-button').addEventListener('click', runSimulation);
  byId('top-run-button').addEventListener('click', runSimulation);

  async function captureWorkspaceSnapshot() {
    const originalSvg = byId('circuit-canvas');
    if (!originalSvg) return null;

    const comps = realComponents();
    let vx = camera.x;
    let vy = camera.y;
    let vw = camera.width;
    let vh = camera.height;

    if (comps.length) {
      const pts = comps.flatMap((c) => [
        { x: c.x - 95, y: c.y - 80 },
        { x: c.x + 95, y: c.y + 80 },
        ...terminalSides(c).map((s) => getTerminalPosition(terminalId(c, s)))
      ]).filter(Boolean);
      const minX = Math.min(...pts.map((p) => p.x));
      const maxX = Math.max(...pts.map((p) => p.x));
      const minY = Math.min(...pts.map((p) => p.y));
      const maxY = Math.max(...pts.map((p) => p.y));
      const pad = 36;
      vx = minX - pad;
      vy = minY - pad;
      vw = Math.max(320, (maxX - minX) + pad * 2);
      vh = Math.max(200, (maxY - minY) + pad * 2);
    }

    const clone = originalSvg.cloneNode(true);
    clone.setAttribute('viewBox', `${vx} ${vy} ${vw} ${vh}`);
    clone.querySelector('#ghost-layer')?.replaceChildren();
    clone.querySelectorAll('.terminal-hit, .wire-hit, .current-flow-dot').forEach((el) => el.remove());

    const cs = getComputedStyle(document.documentElement);
    const themeVars = {
      '--canvas-bg': cs.getPropertyValue('--canvas-bg').trim() || '#11171e',
      '--grid-minor': cs.getPropertyValue('--grid-minor').trim() || '#283542',
      '--grid-major': cs.getPropertyValue('--grid-major').trim() || '#394959',
      '--symbol-stroke': cs.getPropertyValue('--symbol-stroke').trim() || '#d9e3e8',
      '--wire-stroke': cs.getPropertyValue('--wire-stroke').trim() || '#50c49b',
      '--text': cs.getPropertyValue('--text').trim() || '#e7edf2',
      '--muted': cs.getPropertyValue('--muted').trim() || '#9aa6b2',
      '--mint': cs.getPropertyValue('--mint').trim() || '#65e2bd',
      '--gold': cs.getPropertyValue('--gold').trim() || '#efbd6c',
      '--panel': cs.getPropertyValue('--panel').trim() || '#151c24',
      '--border': cs.getPropertyValue('--border').trim() || '#29333e'
    };

    const bgRect = clone.querySelector('.canvas-background');
    if (bgRect) {
      bgRect.setAttribute('x', vx - vw);
      bgRect.setAttribute('y', vy - vh);
      bgRect.setAttribute('width', vw * 3);
      bgRect.setAttribute('height', vh * 3);
    }

    const styleEl = document.createElementNS(svgNS, 'style');
    styleEl.textContent = `
      .component-symbol { stroke: ${themeVars['--symbol-stroke']}; stroke-width: 2.2; fill: ${themeVars['--canvas-bg']}; stroke-linecap: round; stroke-linejoin: round; }
      .component-symbol.accent { stroke: ${themeVars['--gold']}; fill: ${themeVars['--canvas-bg']}; }
      .component-label { fill: ${themeVars['--text']}; font: 600 11px monospace; text-anchor: middle; }
      .component-value { fill: ${themeVars['--muted']}; font: 9px monospace; text-anchor: middle; }
      .node-label rect { fill: ${themeVars['--panel']}; stroke: ${themeVars['--mint']}; stroke-width: 1.1; }
      .node-label.is-ground rect { stroke: ${themeVars['--gold']}; }
      .node-label text { fill: ${themeVars['--text']}; font: 600 9.5px monospace; text-anchor: middle; }
      .terminal { fill: ${themeVars['--canvas-bg']}; stroke: #5a9ee6; stroke-width: 2; }
      .terminal.connected { fill: ${themeVars['--mint']}; stroke: ${themeVars['--canvas-bg']}; stroke-width: 1.8; }
      .wire { fill: none; stroke: ${themeVars['--wire-stroke']}; stroke-width: 2.8; stroke-linecap: round; stroke-linejoin: round; }
      .wire-underlay { fill: none; stroke: ${themeVars['--canvas-bg']}; stroke-width: 8; stroke-linecap: round; stroke-linejoin: round; }
      .wire-joint { fill: ${themeVars['--wire-stroke']}; stroke: ${themeVars['--canvas-bg']}; stroke-width: 1; }
      .switch-arm { stroke: ${themeVars['--mint']}; stroke-width: 2.2; stroke-linecap: round; }
      .wire-arrow { fill: #ffffff; stroke: #0d1a16; stroke-width: 1.4; stroke-linejoin: round; paint-order: stroke; }
    `;
    clone.prepend(styleEl);

    let svgMarkup = new XMLSerializer().serializeToString(clone);
    for (const [varName, val] of Object.entries(themeVars)) {
      svgMarkup = svgMarkup.replaceAll(`var(${varName})`, val);
    }

    const targetW = 1030;
    const targetH = Math.max(360, Math.min(640, Math.round(targetW * (vh / vw))));
    clone.setAttribute('width', String(targetW));
    clone.setAttribute('height', String(targetH));

    const svgBlob = new Blob([svgMarkup], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(svgBlob);

    try {
      const img = await new Promise((resolve, reject) => {
        const image = new Image();
        image.onload = () => resolve(image);
        image.onerror = reject;
        image.src = url;
      });

      const offscreen = document.createElement('canvas');
      offscreen.width = targetW;
      offscreen.height = targetH;
      const ctx2d = offscreen.getContext('2d');
      ctx2d.fillStyle = themeVars['--canvas-bg'];
      ctx2d.fillRect(0, 0, targetW, targetH);
      ctx2d.drawImage(img, 0, 0, targetW, targetH);

      const imageData = ctx2d.getImageData(0, 0, targetW, targetH);
      return {
        width: targetW,
        height: targetH,
        rgba: imageData.data
      };
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  byId('save-button').addEventListener('click', async () => {
    if (!hasValidSimulation) runSimulation();
    const workspaceSnapshot = await captureWorkspaceSnapshot();

    const report = window.CircuitPDF.createCircuitReport({
      state,
      definitions,
      realComponents,
      terminalSides,
      terminalId,
      getTerminalPosition,
      componentById,
      formatNumber,
      formatCurrent,
      formatVoltage,
      formatSignedCurrent,
      formatPower,
      wireRoutes,
      computeWireCurrents: (branchRows) => window.CircuitSolver.computeWireCurrents(
        { state, getTerminalPosition, terminalSides, terminalId },
        branchRows
      ),
      statusMessage: byId('sim-message').textContent,
      workspaceSnapshot
    }, hasValidSimulation ? latestSimulation : null);

    const url = URL.createObjectURL(report);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'current-circuit-report.pdf';
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1500);
    showToast('Circuit analysis saved as current-circuit-report.pdf.');
  });

  function renderFlowPath(result) {
    const box = byId('flow-direction');
    const active = result.branchRows.filter((branch) => branch.current !== null && Math.abs(branch.current) > 1e-9);
    if (!active.length) { box.classList.add('hidden'); return; }
    const edges = active.map((branch) => branch.current > 0
      ? { label: branch.label, from: branch.nodeA, to: branch.nodeB, type: branch.type }
      : { label: branch.label, from: branch.nodeB, to: branch.nodeA, type: branch.type });
    const first = edges.find((edge) => isSourceType(edge.type)) || edges[0];
    const names = [first.label];
    const used = new Set([first]);
    let node = first.to;
    while (node !== first.from) {
      const next = edges.find((edge) => !used.has(edge) && edge.from === node);
      if (!next) break;
      used.add(next);
      names.push(next.label);
      node = next.to;
    }
    if (node === first.from) names.push(first.label);
    byId('flow-path').textContent = names.join(' → ');
    box.classList.remove('hidden');
  }

  function renderSimulation(result) {
    componentLayer.querySelectorAll('.current-flow-dot, .lead-arrow').forEach((dot) => dot.remove());
    renderFlowPath(result);
    renderWireArrows();
    const activeWireIds = new Set(result.activeWireIds);
    wireLayer.querySelectorAll('.wire').forEach((wire) => {
      wire.classList.toggle('current-flow', activeWireIds.has(wire.dataset.wire));
    });
    for (const branch of result.branchRows) {
      const component = componentById(branch.id);
      if (!component) continue;
      const group = componentLayer.querySelector(`[data-id="${component.id}"]`);
      if (!group) continue;
      if (branch.type === 'lamp') {
        const circle = group.querySelector('circle:not(.terminal)');
        if (circle) circle.style.filter = Math.abs(branch.current || 0) > 0.001 ? 'drop-shadow(0 0 9px #efbd6c)' : '';
      }
      if (branch.current === null || Math.abs(branch.current) < 1e-12) continue;
      const symbol = group.querySelector('.component-symbol');
      if (!symbol) continue;

      const reach = definitions[component.type].terminals;
      let start = branch.current > 0 ? -reach : reach;
      let end = -start;
      if (component.type === 'opamp') {
        // Inputs draw no current; show flow only on the output lead (positive = sourcing out of the pin).
        start = branch.current > 0 ? 24 : reach;
        end = branch.current > 0 ? reach : 24;
      }
      const dot = makeSvg('circle', { cx: start, cy: 0, r: 3, class: 'current-flow-dot' });
      if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        dot.append(makeSvg('animate', {
          attributeName: 'cx',
          values: `${start};${end}`,
          dur: '1s',
          repeatCount: 'indefinite'
        }));
      }
      symbol.append(dot);
    }
  }

  byId('reset-button').addEventListener('click', () => {
    pushHistory();
    state.components = [];
    state.wires = [];
    state.selected = null;
    state.pendingTerminal = null;
    state.nextId = 1;
    targetCamera.x = 0;
    targetCamera.y = 0;
    targetCamera.width = 1000;
    syncCameraAspect(false);
    document.querySelector('.zoom-label').textContent = '100%';
    updateInspector();
    render();
    invalidateSimulation();
    byId('sim-message').className = 'sim-message error';
    byId('sim-message').textContent = 'Circuit error: The workspace is empty. Add a source, load, and ground, then connect their terminals.';
    setTool('select');
    showToast('Started a new empty circuit.');
  });

  byId('help-button').addEventListener('click', () => byId('help-modal').classList.remove('hidden'));
  byId('close-help').addEventListener('click', () => byId('help-modal').classList.add('hidden'));
  byId('help-modal').addEventListener('click', (event) => {
    if (event.target === byId('help-modal')) byId('help-modal').classList.add('hidden');
  });

  byId('properties-tab').addEventListener('click', () => switchInspectorTab('properties'));
  byId('results-tab').addEventListener('click', () => switchInspectorTab('results'));

  byId('component-value').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') event.target.blur();
  });

  const themeBtn = byId('theme-toggle-button');
  function applyTheme(theme) {
    if (theme === 'light') {
      document.documentElement.setAttribute('data-theme', 'light');
      themeBtn.textContent = '🌙';
      themeBtn.title = 'Switch to Dark theme';
      themeBtn.setAttribute('aria-label', 'Switch to Dark theme');
    } else {
      document.documentElement.removeAttribute('data-theme');
      themeBtn.textContent = '☀️';
      themeBtn.title = 'Switch to Light theme';
      themeBtn.setAttribute('aria-label', 'Switch to Light theme');
    }
  }

  themeBtn.addEventListener('click', () => {
    const isLight = document.documentElement.getAttribute('data-theme') === 'light';
    const nextTheme = isLight ? 'dark' : 'light';
    applyTheme(nextTheme);
    showToast(`Switched to ${nextTheme === 'light' ? 'Soft Light' : 'Dark'} mode`);
  });

  function updateCanvasHintForViewport() {
    const hint = byId('canvas-hint');
    if (!hint) return;
    if (window.innerWidth <= 720) {
      hint.innerHTML = '<span><span class="hint-key">1-finger drag</span> pan</span><span class="hint-divider">·</span><span><span class="hint-key">2-finger pinch</span> zoom</span>';
    } else {
      hint.innerHTML = '<span><span class="hint-key">Right-drag / 1-finger</span> pan</span><span class="hint-divider">·</span><span><span class="hint-key">Smooth Scroll / Pinch</span> zoom</span>';
    }
  }

  window.addEventListener('resize', () => {
    syncCameraAspect(true);
    updateCanvasHintForViewport();
    switchInspectorTab(byId('results-tab').classList.contains('active') ? 'results' : 'properties');
  });

  // Initial example loop: 12 V source with two 1 kΩ resistors in series
  const battery = addComponent('battery', 264, 336, 270, { label: 'V1', value: 12 }, false);
  const resistor1 = addComponent('resistor', 504, 168, 0, { label: 'R1', value: 1000 }, false);
  const resistor2 = addComponent('resistor', 744, 336, 90, { label: 'R2', value: 1000 }, false);
  const corners = [[264, 168], [744, 168], [744, 504], [264, 504]].map(([x, y]) => terminalId(addJunction(x, y), 'a'));
  addComponent('ground', 264, 504, 0, { label: 'GND' }, false);
  const link = (from, to) => ({ id: `w${state.nextId++}`, from, to });
  state.wires = [
    link(terminalId(battery, 'b'), corners[0]),
    link(corners[0], terminalId(resistor1, 'a')),
    link(terminalId(resistor1, 'b'), corners[1]),
    link(corners[1], terminalId(resistor2, 'a')),
    link(terminalId(resistor2, 'b'), corners[2]),
    link(corners[2], corners[3]),
    link(corners[3], terminalId(battery, 'a'))
  ];

  state.selected = null;
  updateInspector();
  updateCanvasHintForViewport();
  updateHistoryButtons();
  render();
  requestAnimationFrame(() => {
    syncCameraAspect(true);
    fitCircuitInView();
  });
})();
