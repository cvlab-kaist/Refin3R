"use strict";

// Interactive DA3 vs Refin3R point clouds, every pixel (build_project_pointclouds.py), as a 2 x 2 grid:
// RGB on top, error map below, DA3 left, Refin3R right, all under one camera. Three.js and the data load
// only when the viewer approaches the viewport. Points are in random order, GT pixels first, split into
// chunk files; each chunk of k points holds
//   Refin3R xyz int16[k*3] | DA3 xyz int16[k*3] | rgb uint8[k*3] | Refin3R err uint8[k] | DA3 err uint8[k]
// and is drawn as soon as it arrives, so the cloud fills in while the rest streams. Positions stay int16
// on the GPU (normalised attribute, scaled back by the object transform). Frames are drawn on change only.
(() => {
  const root = document.querySelector("#pointclouds");
  if (!root) return;
  const THREE_URL = "https://cdn.jsdelivr.net/npm/three@0.147.0/build/three.min.js";
  const ORBIT_URL = "https://cdn.jsdelivr.net/npm/three@0.147.0/examples/js/controls/OrbitControls.js";
  const BYTES_PER_POINT = 17;
  const IN_FLIGHT = 3;                          // chunk requests open at once for the shown scene
  const METHODS = [
    { key: "da3", xyz: 1, err: 1 },
    { key: "ours", xyz: 0, err: 0 },
  ];
  const PANELS = [
    { id: "da3_rgb", m: "da3", color: "rgb", row: 0, col: 0 },
    { id: "ours_rgb", m: "ours", color: "rgb", row: 0, col: 1 },
    { id: "da3_err", m: "da3", color: "err", row: 1, col: 0 },
    { id: "ours_err", m: "ours", color: "err", row: 1, col: 1 },
  ];
  const $ = (selector) => root.querySelector(selector);
  const stage = $(".pc-stage");
  const canvas = $(".pc-canvas");
  const statusBox = $(".pc-status");
  const tabs = [...root.querySelectorAll("[data-pc-scene]")];
  const coarsePointer = window.matchMedia("(pointer: coarse)");

  let manifest, THREE, renderer, camera, controls, material, cutPlane, JET;
  let current = null, shownKey = null, sceneIndex = 0, loadToken = 0, visible = false, active = false, dirty = true;
  const files = new Map();      // chunk file -> Promise<ArrayBuffer>
  const loaded = new Map();     // scene key -> streaming state with geometries
  const scenes = {}, points = {};

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = src; s.async = false; s.onload = resolve; s.onerror = () => reject(new Error(`could not load ${src}`));
      document.head.appendChild(s);
    });
  }
  function setStatus(text, isError) {
    statusBox.hidden = !text;
    statusBox.textContent = text || "";
    statusBox.classList.toggle("is-error", !!isError);
  }
  const requestRender = () => { dirty = true; };

  /* ---------- data ---------- */
  // "no-cache" revalidates with the server, so a rebuilt data set never mixes with stale chunks.
  function fetchFile(file) {
    if (!files.has(file)) {
      const p = fetch(file, { cache: "no-cache" }).then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status} for ${file.split("/").pop()}`);
        return res.arrayBuffer();
      });
      files.set(file, p);
      p.catch(() => files.delete(file));
    }
    return files.get(file);
  }
  function jetTable() {
    const t = new Uint8Array(256 * 3);
    for (let i = 0; i < 256; i++) {
      const x = i / 255;
      t[i * 3] = Math.min(Math.max(1.5 - Math.abs(4 * x - 3), 0), 1) * 255;
      t[i * 3 + 1] = Math.min(Math.max(1.5 - Math.abs(4 * x - 2), 0), 1) * 255;
      t[i * 3 + 2] = Math.min(Math.max(1.5 - Math.abs(4 * x - 1), 0), 1) * 255;
    }
    return t;
  }
  // Full-size attributes per scene; chunks are copied in as they arrive and only the new range is uploaded.
  function createState(scene) {
    const n = scene.n, rgb = new THREE.BufferAttribute(new Uint8Array(n * 3), 3, true);
    const st = { scene, count: 0, attrs: [rgb], geo: {}, pos: {}, col: {}, rgb, resume: null };
    for (const m of METHODS) {
      st.pos[m.key] = new THREE.BufferAttribute(new Int16Array(n * 3), 3, true);
      st.col[m.key] = new THREE.BufferAttribute(new Uint8Array(n * 3), 3, true);
      st.attrs.push(st.pos[m.key], st.col[m.key]);
    }
    for (const p of PANELS) {
      const g = new THREE.BufferGeometry();
      g.setAttribute("position", st.pos[p.m]);
      g.setAttribute("color", p.color === "rgb" ? rgb : st.col[p.m]);
      g.setDrawRange(0, 0);
      st.geo[p.id] = g;
    }
    return st;
  }
  function addChunk(st, buf, k) {
    if (buf.byteLength !== k * BYTES_PER_POINT) throw new Error(`chunk size ${buf.byteLength} B, expected ${k * BYTES_PER_POINT} B`);
    const s0 = st.count, g = st.scene.g;
    st.rgb.array.set(new Uint8Array(buf, k * 12, k * 3), s0 * 3);
    for (const m of METHODS) {
      st.pos[m.key].array.set(new Int16Array(buf, m.xyz * k * 6, k * 3), s0 * 3);
      const e = new Uint8Array(buf, k * 15 + m.err * k, k), col = st.col[m.key].array;
      for (let i = 0, j = s0 * 3; i < k; i++, j += 3) { const c = e[i] * 3; col[j] = JET[c]; col[j + 1] = JET[c + 1]; col[j + 2] = JET[c + 2]; }
    }
    st.count += k;
    for (const a of st.attrs) markDirty(a, s0, st.count);
    for (const p of PANELS) st.geo[p.id].setDrawRange(0, p.color === "err" ? Math.min(st.count, g) : st.count);
  }
  // Each attribute remembers the range not yet on the GPU (chunks of a hidden scene land between
  // its frames), and the next render uploads just that range.
  function markDirty(a, from, to) {
    a.pend = a.pend ? [Math.min(a.pend[0], from), Math.max(a.pend[1], to)] : [from, to];
    a.updateRange.offset = a.pend[0] * 3; a.updateRange.count = (a.pend[1] - a.pend[0]) * 3;
    a.needsUpdate = true;
  }
  // A scene streams only while it is the one shown, so switching tabs does not split the bandwidth.
  function untilShown(st) {
    return shownKey === st.scene.key ? null : new Promise((resolve) => { st.resume = resolve; });
  }
  function loadScene(scene) {
    if (loaded.has(scene.key)) return loaded.get(scene.key);
    const st = createState(scene), chunks = scene.chunks;
    loaded.set(scene.key, st);
    st.done = (async () => {
      for (let i = 0; i < chunks.length; i++) {
        const wait = untilShown(st);
        if (wait) await wait;
        for (let j = i; j < Math.min(chunks.length, i + IN_FLIGHT); j++) fetchFile(chunks[j].file);
        addChunk(st, await fetchFile(chunks[i].file), chunks[i].n);
        files.delete(chunks[i].file);                      // the copy lives in the attributes now
        if (current && current.st === st) { requestRender(); updateProgress(); }
        if (i === 0) st.firstResolve();
      }
    })();
    st.first = new Promise((resolve, reject) => { st.firstResolve = resolve; st.done.catch(reject); });
    st.done.catch(() => { if (loaded.get(scene.key) === st) loaded.delete(scene.key); });
    return st;
  }
  function updateProgress() {
    const el = $(".pc-progress");
    if (!current) { el.hidden = true; return; }
    const st = current.st, n = st.scene.n;
    el.hidden = st.count >= n;
    el.textContent = `Loading points ${Math.round(st.count / n * 100)}%`;
  }

  /* ---------- camera ---------- */
  function camAxes(c) {
    const R = c.c2w;
    return { C: new THREE.Vector3(R[3], R[7], R[11]), y: new THREE.Vector3(R[1], R[5], R[9]), z: new THREE.Vector3(R[2], R[6], R[10]) };
  }
  function resetView() {
    if (!current) return;
    const scene = current.scene, pre = scene.preset;
    if (pre.camera) {
      camera.position.fromArray(pre.camera.position); camera.up.fromArray(pre.camera.up);
      controls.target.fromArray(pre.camera.target); camera.fov = pre.camera.fov;
    } else {
      const c = scene.cams[pre.view || 0], a = camAxes(c);
      camera.up.copy(a.y.clone().negate());
      const pos = a.C.clone();
      if (pre.overview) pos.addScaledVector(a.z, -0.6 * scene.zmed).addScaledVector(a.y, -0.35 * scene.zmed);
      camera.position.copy(pos);
      controls.target.copy(a.C.clone().addScaledVector(a.z, scene.zmed));
      camera.fov = 2 * Math.atan(scene.H / 2 / c.f[1]) * 180 / Math.PI;
    }
    camera.updateProjectionMatrix();
    controls.update();
    // A cut plane locked in front of the preset camera opens the near wall of indoor rooms.
    const clip = pre.cut > 0 ? [cutPlane] : [];
    if (clip.length) {
      const n = new THREE.Vector3(); camera.getWorldDirection(n);
      cutPlane.setFromNormalAndCoplanarPoint(n, camera.position.clone().addScaledVector(n, pre.cut / 100 * scene.zmed));
    }
    if (clip.length !== material.clippingPlanes.length) { material.clippingPlanes = clip; material.needsUpdate = true; }
    requestRender();
  }

  /* ---------- layout + render ---------- */
  function layout() {
    const r = stage.getBoundingClientRect();
    const W = Math.max(2, Math.floor(r.width)), H = Math.max(2, Math.floor(r.height));
    const xs = [0, Math.round(W / 2), W], ys = [0, Math.round(H / 2), H];
    return PANELS.map((p) => ({ ...p, x: xs[p.col], y: ys[p.row], w: xs[p.col + 1] - xs[p.col], h: ys[p.row + 1] - ys[p.row], W, H }));
  }
  function render() {
    const panels = layout(), { W, H } = panels[0];
    const pr = renderer.getPixelRatio();
    if (canvas.width !== Math.floor(W * pr) || canvas.height !== Math.floor(H * pr)) renderer.setSize(W, H, false);
    renderer.setScissorTest(true);
    for (const p of panels) {
      const y = H - p.y - p.h;
      renderer.setViewport(p.x, y, p.w, p.h); renderer.setScissor(p.x, y, p.w, p.h);
      renderer.clear();
      if (!current) continue;
      camera.aspect = p.w / p.h; camera.updateProjectionMatrix();
      renderer.render(scenes[p.id], camera);
    }
    if (current) for (const a of current.st.attrs) a.pend = null;   // every attribute is drawn, so all are uploaded
  }
  function loop() {
    requestAnimationFrame(loop);
    if (!visible || !controls) return;
    if (controls.update()) dirty = true;               // true while dragging or damping
    if (dirty) { dirty = false; render(); }
  }

  /* ---------- labels ---------- */
  function updateLabels() {
    if (!current) return;
    const scene = current.scene;
    root.querySelectorAll("[data-pc-stat]").forEach((el) => {
      const st = scene.stats[el.dataset.pcStat];
      el.textContent = `AUC@1 ${st.auc1.toFixed(1)} · AUC@5 ${st.auc5.toFixed(1)}`;
    });
    $(".pc-legend-max").textContent = `${scene.preset.vmax}`;
    $(".pc-legend-unit").textContent = `Error (${scene.unit})`;
    $(".pc-scene-meta").textContent = `${scene.name} · ${scene.views} · ${scene.n.toLocaleString("en-US")} points` +
      (scene.preset.gt ? " · GT region" : "");
    $(".pc-stats-unit").textContent = scene.unit;
  }

  /* ---------- interaction ---------- */
  function setActive(on) {
    active = on;
    stage.classList.toggle("is-active", on);
    if (controls) controls.enabled = on || !coarsePointer.matches;
    canvas.style.touchAction = on ? "none" : "pan-y";
  }
  function panelAt(x, y) {
    return layout().find((p) => x >= p.x && x < p.x + p.w && y >= p.y && y < p.y + p.h);
  }
  // Wheel flies toward the cursor (no dolly limit at the orbit target). Only after the viewer is clicked,
  // so scrolling the page over it still scrolls the page.
  let raycaster = null;
  function onWheel(event) {
    if (!active || !current) return;
    event.preventDefault(); event.stopImmediatePropagation();
    const r = stage.getBoundingClientRect(), x = event.clientX - r.left, y = event.clientY - r.top, p = panelAt(x, y);
    if (!p) return;
    camera.aspect = p.w / p.h; camera.updateProjectionMatrix();
    if (!raycaster) raycaster = new THREE.Raycaster();
    raycaster.setFromCamera(new THREE.Vector2((x - p.x) / p.w * 2 - 1, -((y - p.y) / p.h) * 2 + 1), camera);
    const dir = raycaster.ray.direction.clone().normalize(), fwd = new THREE.Vector3(); camera.getWorldDirection(fwd);
    const floor = current.ext * 0.004;
    const dy = Math.max(-200, Math.min(200, event.deltaMode === 1 ? event.deltaY * 33 : event.deltaY));
    const f = Math.exp(-dy * 0.0015 * (event.shiftKey ? 0.25 : 1));
    const d = Math.max(camera.position.distanceTo(controls.target), floor);
    const along = d / Math.max(dir.dot(fwd), 0.2);
    camera.position.addScaledVector(dir, along * (1 - 1 / f));
    controls.target.copy(camera.position).addScaledVector(fwd, Math.max(d / f, floor));
    requestRender();
  }

  /* ---------- scenes ---------- */
  async function showScene(index) {
    sceneIndex = (index + manifest.scenes.length) % manifest.scenes.length;
    tabs.forEach((tab, i) => { tab.setAttribute("aria-selected", String(i === sceneIndex)); tab.tabIndex = i === sceneIndex ? 0 : -1; });
    const scene = manifest.scenes[sceneIndex], token = ++loadToken;
    shownKey = scene.key;
    const st = loadScene(scene);
    if (st.resume) { const r = st.resume; st.resume = null; r(); }
    if (!st.count) setStatus(`Loading ${scene.name}…`);
    try {
      await st.first;
      if (token !== loadToken) return;
      const mid = new THREE.Vector3(...scene.mid), half = new THREE.Vector3(...scene.half);
      for (const p of PANELS) {
        const o = points[p.id];
        o.geometry = st.geo[p.id];
        o.position.copy(mid); o.scale.copy(half); o.updateMatrix();
      }
      const ext = half.length() * 2;
      current = { scene, st, ext };
      camera.near = Math.max(ext * 1e-5, 1e-5); camera.far = ext * 20;
      updateLabels(); resetView(); setStatus(""); updateProgress();
      $(".pc-live").textContent = `${scene.name} point clouds loading.`;
      await st.done;
      if (token !== loadToken) return;
      $(".pc-live").textContent = `${scene.name} point clouds loaded.`;
      // Prefetch the first chunk of the next dataset only.
      const next = manifest.scenes[(sceneIndex + 1) % manifest.scenes.length];
      if (!loaded.has(next.key)) fetchFile(next.chunks[0].file).catch(() => {});
    } catch (err) {
      if (token === loadToken) setStatus(`Could not load the ${scene.name} point clouds (${err.message}). Click the tab to retry.`, true);
    }
  }

  async function init() {
    setStatus("Loading viewer…");
    try {
      const manifestPromise = fetch("assets/pointclouds/scenes.json", { cache: "no-cache" }).then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status} for scenes.json`);
        return r.json();
      });
      // Start the first scene download while three.js loads.
      manifestPromise.then((m) => fetchFile(m.scenes[0].chunks[0].file)).catch(() => {});
      if (!window.THREE) await loadScript(THREE_URL);
      if (!window.THREE.OrbitControls) await loadScript(ORBIT_URL);
      THREE = window.THREE;
      manifest = await manifestPromise;
    } catch (err) {
      setStatus(`The 3D viewer could not start (${err.message}).`, true);
      return;
    }
    JET = jetTable();
    renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: "high-performance" });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
    renderer.setClearColor(0xffffff, 1);
    renderer.localClippingEnabled = true;
    camera = new THREE.PerspectiveCamera(50, 1, 0.01, 1000);
    material = new THREE.PointsMaterial({ size: 2, vertexColors: true, sizeAttenuation: false });
    material.clippingPlanes = [];
    cutPlane = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0);
    for (const p of PANELS) {
      scenes[p.id] = new THREE.Scene();
      points[p.id] = new THREE.Points(new THREE.BufferGeometry(), material);
      points[p.id].frustumCulled = false;
      points[p.id].matrixAutoUpdate = false;
      scenes[p.id].add(points[p.id]);
    }
    controls = new THREE.OrbitControls(camera, canvas);
    controls.enableDamping = true; controls.dampingFactor = 0.12; controls.screenSpacePanning = true;
    controls.enableZoom = coarsePointer.matches;           // pinch on touch screens; the wheel is handled below
    canvas.addEventListener("wheel", onWheel, { passive: false });
    setActive(false);
    $(".pc-size").addEventListener("input", (e) => { material.size = +e.target.value; requestRender(); });
    $(".pc-reset").addEventListener("click", resetView);
    requestAnimationFrame(loop);
    showScene(0);
  }

  tabs.forEach((tab, index) => {
    tab.addEventListener("click", () => { if (manifest) showScene(index); });
    tab.addEventListener("keydown", (event) => {
      const targets = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: tabs.length - 1 };
      if (!(event.key in targets) || !manifest) return;
      event.preventDefault();
      showScene(targets[event.key]);
      tabs[sceneIndex].focus();
    });
  });
  stage.addEventListener("pointerdown", () => setActive(true));
  document.addEventListener("pointerdown", (e) => { if (active && !stage.contains(e.target)) setActive(false); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && active) setActive(false); });

  // Wide screens keep a landscape grid; narrow ones a taller one. CSS sizes the stage from this class.
  new ResizeObserver(() => {
    stage.classList.toggle("is-stacked", root.clientWidth < 640);
    requestRender();
  }).observe(root);

  let started = false;
  new IntersectionObserver((entries) => {
    entries.forEach((entry) => {
      visible = entry.isIntersecting;
      if (visible) requestRender();
      if (visible && !started) { started = true; init(); }
    });
  }, { rootMargin: "600px 0px" }).observe(stage);
})();
