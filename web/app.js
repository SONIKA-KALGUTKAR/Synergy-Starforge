/* KYBER Liquid Glass Web Application (Desktop 3D + Anatomy Simulator + Analysis) */
(() => {
  "use strict";

  const APP = {
    view: "desktop",
    subView: "workbench",
    starKey: "Kepler-10",
    starList: [],
    starResp: null,
    selectedCandIdx: 0,
    detrendMode: "overlay",
    triageData: null,
    triageVerdicts: new Set(["PLANET CANDIDATE", "NEEDS REVIEW", "LIKELY FALSE POSITIVE"]),
    benchmarksData: null,
  };

  const PLOTLY_BASE = {
    template: "plotly_dark",
    paper_bgcolor: "rgba(0,0,0,0)",
    plot_bgcolor: "rgba(10,14,22,0.72)",
    font: { family: "Space Grotesk, Inter, sans-serif", color: "#e2e8f0", size: 11.5 },
    margin: { l: 52, r: 18, t: 36, b: 40 },
    xaxis: { gridcolor: "rgba(255,255,255,0.08)", zerolinecolor: "rgba(255,255,255,0.16)" },
    yaxis: { gridcolor: "rgba(255,255,255,0.08)", zerolinecolor: "rgba(255,255,255,0.16)" },
  };
  const PLOTLY_CFG = { responsive: true, displaylogo: false };
  function plotLayout(titleStr, extra = {}) {
    const out = { ...PLOTLY_BASE, ...extra };
    if (titleStr) out.title = { text: titleStr, font: { size: 12.5, color: "#f8fafc" } };
    if (extra.xaxis) out.xaxis = { ...PLOTLY_BASE.xaxis, ...extra.xaxis, ...(typeof extra.xaxis.title === "string" ? { title: { text: extra.xaxis.title } } : {}) };
    if (extra.yaxis) out.yaxis = { ...PLOTLY_BASE.yaxis, ...extra.yaxis, ...(typeof extra.yaxis.title === "string" ? { title: { text: extra.yaxis.title } } : {}) };
    return out;
  }

  // ==================== NAVIGATION & STAR LOADING ====================
  let plotlyLoadPromise = null;
  function ensurePlotly() {
    if (window.Plotly) return Promise.resolve();
    if (plotlyLoadPromise) return plotlyLoadPromise;
    plotlyLoadPromise = new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = "/vendor/plotly.min.js";
      s.async = true;
      s.onload = () => resolve();
      s.onerror = () => reject(new Error("Failed to load plotly.min.js"));
      document.head.appendChild(s);
    });
    return plotlyLoadPromise;
  }

  async function switchView(viewName) {
    APP.view = viewName;
    document.querySelectorAll(".view-section").forEach(el => el.classList.remove("active"));
    document.getElementById(`view-${viewName}`).classList.add("active");
    document.querySelectorAll(".top-navbar .nav-pill").forEach(b => b.classList.toggle("active", b.dataset.view === viewName));
    const navEl = document.querySelector(".top-navbar");
    if (navEl) navEl.classList.remove("nav-hidden");
    if (viewName === "analysis") {
      await ensurePlotly();
      if (APP.subView === "workbench") renderWorkbench();
      if (APP.subView === "triage") ensureTriageLoaded();
      if (APP.subView === "sandbox") ensureStressLabLoaded();
      if (APP.subView === "proof") ensureBenchmarksLoaded();
    }
    if (viewName === "anatomy" && window._markAnatAllDirty) {
      window._markAnatAllDirty();
    }
    if (viewName === "desktop") onDesktopResize();
  }

  async function switchSubView(subName) {
    APP.subView = subName;
    document.querySelectorAll("#analysis-subnav .nav-pill").forEach(b => b.classList.toggle("active", b.dataset.sub === subName));
    document.querySelectorAll(".sub-pane").forEach(p => p.classList.remove("active"));
    document.getElementById(`pane-${subName}`).classList.add("active");
    await ensurePlotly();
    if (subName === "workbench") renderWorkbench();
    if (subName === "triage") ensureTriageLoaded();
    if (subName === "sandbox") ensureStressLabLoaded();
    if (subName === "proof") ensureBenchmarksLoaded();
  }

  async function jumpToAnalysis(subName, optionalStarKey = null) {
    if (optionalStarKey && optionalStarKey !== APP.starKey) {
      await loadStar(optionalStarKey);
    }
    switchView("analysis");
    switchSubView(subName);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  async function loadStar(starKey) {
    APP.starKey = starKey;
    const sel = document.getElementById("global-star-select");
    if (sel && Array.from(sel.options).some(o => o.value === starKey)) {
      sel.value = starKey;
    }
    const resp = await fetch(`/api/star/${encodeURIComponent(starKey)}`);
    if (!resp.ok) throw new Error(`Failed loading ${starKey}: ${resp.status}`);
    APP.starResp = await resp.json();
    APP.selectedCandIdx = 0;
    updateDesktopScene(APP.starResp.orbital_payload);
    syncAnatomyToStar();
    if (APP.view === "analysis" && APP.subView === "workbench") {
      renderWorkbench();
    }
  }

  // ==================== DESKTOP 3D HERO (THREE.JS) ====================
  const D3D = {
    initialized: false,
    scene: null, camera: null, renderer: null, controls: null,
    starMesh: null, starUniforms: null, coronaInner: null, coronaOuter: null,
    starfieldHi: null, starfieldLo: null, milkyWay: null, hzMesh: null,
    orbitGroup: null, solarGroup: null, earthRefMesh: null,
    planetEntries: [], clickableMeshes: [], autoPins: [], solarLabels: [],
    overlayPool: [], payload: null,
    state: {
      playing: true, simDays: 0, focusedIdx: 0, observerMode: false,
      solarCompare: false, trueScale: false, lowPower: false,
      showOrbits: true, showLabels: false, showHZ: true, showPins: false,
      dockVisible: true, flyTargetPos: null, flyTargetLook: null,
      speedDaysPerSec: 0.0366, selectedPin: null,
      tourActive: false, tourPaused: false, tourStep: 0, tourElapsed: 0,
    },
    HERO_LOOK_AT: null, HERO_CAM_POS: null,
  };

  function makeCoronaTexture(hexColor, soft) {
    const c = document.createElement("canvas"); c.width = 256; c.height = 256;
    const ctx = c.getContext("2d");
    const g = ctx.createRadialGradient(128, 128, soft ? 8 : 16, 128, 128, 128);
    g.addColorStop(0.0, soft ? "rgba(255,250,240,0.55)" : "rgba(255,252,240,0.96)");
    g.addColorStop(0.28, hexColor + (soft ? "48" : "b8"));
    g.addColorStop(0.64, hexColor + "1c");
    g.addColorStop(1.0, "rgba(0,0,0,0)");
    ctx.fillStyle = g; ctx.fillRect(0, 0, 256, 256);
    return new THREE.CanvasTexture(c);
  }

  const TEX_LOADER = new THREE.TextureLoader();
  const PLANET_TEX_CACHE = {};

  function loadRealTexture(filename) {
    if (PLANET_TEX_CACHE[filename]) return PLANET_TEX_CACHE[filename];
    const tex = TEX_LOADER.load(`/assets/planets/${filename}`);
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.anisotropy = 4;
    PLANET_TEX_CACHE[filename] = tex;
    return tex;
  }

  function getPlanetTextureForBody(planet, idx) {
    const bodyType = (planet && planet.body_type) || "terrestrial";
    const phys = (planet && planet.physical) || {};
    const teq = Number(phys.teq_k || 0);
    const hz = String(phys.hz_status || "");
    if (bodyType === "eb_star") {
      return makePlanetTexture("eb_star", idx);
    }
    if (bodyType === "gas_giant") {
      const pool = teq > 900 ? ["jupiter.jpg", "venus.jpg", "saturn.jpg"] : ["jupiter.jpg", "saturn.jpg"];
      return loadRealTexture(pool[idx % pool.length]);
    }
    if (bodyType === "sub_neptune") {
      const pool = ["neptune.jpg", "uranus.jpg"];
      return loadRealTexture(pool[idx % pool.length]);
    }
    if (hz === "Inside Conservative HZ" || (teq >= 200 && teq <= 345)) {
      return loadRealTexture("earth.jpg");
    }
    if (teq > 900) {
      const pool = ["venus.jpg", "mars.jpg", "mercury.jpg"];
      return loadRealTexture(pool[idx % pool.length]);
    }
    const rockyPool = ["mars.jpg", "mercury.jpg", "moon.jpg"];
    return loadRealTexture(rockyPool[idx % rockyPool.length]);
  }

  function makeEarthTexture() {
    return loadRealTexture("earth.jpg");
  }

  function makePlanetTexture(bodyType, seedIdx) {
    const c = document.createElement("canvas"); c.width = 256; c.height = 128;
    const ctx = c.getContext("2d");
    let s = (seedIdx + 1) * 9301 + 49297;
    const rand = () => { s = (s * 16807) % 2147483647; return (s - 1) / 2147483646; };
    if (bodyType === "eb_star") {
      const g = ctx.createLinearGradient(0, 0, 256, 128);
      g.addColorStop(0, "#ff9d47"); g.addColorStop(0.5, "#ff6b2b"); g.addColorStop(1, "#ffae5c");
      ctx.fillStyle = g; ctx.fillRect(0, 0, 256, 128);
    } else if (bodyType === "gas_giant") {
      const bands = ["#d4a373", "#faedcd", "#b5838d", "#e5989b", "#cdb4db", "#e9c46a"];
      for (let y = 0; y < 128; y += 6) { ctx.fillStyle = bands[Math.floor((y / 6 + seedIdx) % bands.length)]; ctx.fillRect(0, y, 256, 7); }
    } else if (bodyType === "sub_neptune") {
      const g = ctx.createLinearGradient(0, 0, 0, 128);
      g.addColorStop(0, "#0284c7"); g.addColorStop(0.5, "#38bdf8"); g.addColorStop(1, "#0369a1");
      ctx.fillStyle = g; ctx.fillRect(0, 0, 256, 128);
    } else {
      ctx.fillStyle = "#64748b"; ctx.fillRect(0, 0, 256, 128);
      for (let i = 0; i < 120; i++) {
        ctx.fillStyle = rand() > 0.45 ? "rgba(148,163,184,0.38)" : "rgba(51,65,85,0.52)";
        ctx.beginPath(); ctx.arc(rand() * 256, rand() * 128, 2 + rand() * 7, 0, Math.PI * 2); ctx.fill();
      }
    }
    return new THREE.CanvasTexture(c);
  }

  function starSeedFromId(str) {
    let h = 2166136261;
    const s = String(str || "KYBER");
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0) % 10000;
  }

  function spectralProfileFromTeff(teff) {
    const t = Number(teff || 5778);
    if (t < 3900) return { color: "#ff5a2a", spotColor: "#450a0a", spotStrength: 0.52, granScale: 2.5, cInner: "#ff6b35", cOuter: "#dc2626", cScale: 0.72 };
    if (t < 5200) return { color: "#ffb35c", spotColor: "#7c2d12", spotStrength: 0.32, granScale: 3.1, cInner: "#fb923c", cOuter: "#f59e0b", cScale: 0.88 };
    if (t < 6000) return { color: "#fff1c7", spotColor: "#b45309", spotStrength: 0.16, granScale: 3.8, cInner: "#fde68a", cOuter: "#60a5fa", cScale: 1.00 };
    return { color: "#e6f0ff", spotColor: "#93c5fd", spotStrength: 0.08, granScale: 4.8, cInner: "#dbeafe", cOuter: "#38bdf8", cScale: 1.24 };
  }

  function initDesktop3D() {
    if (D3D.initialized) return;
    D3D.initialized = true;
    const container = document.getElementById("webgl-container");
    const w = container.clientWidth || 1280;
    const h = container.clientHeight || 760;

    D3D.HERO_LOOK_AT = new THREE.Vector3(-2.6, 0.0, 0.0);
    D3D.HERO_CAM_POS = new THREE.Vector3(-2.6, 7.6, 20.5);
    D3D.scene = new THREE.Scene();
    D3D.camera = new THREE.PerspectiveCamera(42, w / h, 0.1, 2000);
    D3D.camera.position.copy(D3D.HERO_CAM_POS);

    D3D.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: "high-performance" });
    D3D.renderer.setSize(w, h);
    D3D.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
    container.appendChild(D3D.renderer.domElement);
    D3D.heroInView = true;
    const heroStageEl = document.getElementById("hero-stage");
    if (heroStageEl && "IntersectionObserver" in window) {
      new IntersectionObserver(entries => {
        D3D.heroInView = entries[0]?.isIntersecting !== false;
      }, { threshold: 0.05 }).observe(heroStageEl);
    }

    D3D.controls = new THREE.OrbitControls(D3D.camera, D3D.renderer.domElement);
    D3D.controls.target.copy(D3D.HERO_LOOK_AT);
    D3D.controls.enableDamping = true;
    D3D.controls.dampingFactor = 0.06;
    D3D.controls.minDistance = 4.5;
    D3D.controls.maxDistance = 190;

    D3D.scene.add(new THREE.AmbientLight(0x334155, 0.72));
    const starLight = new THREE.PointLight(0xfff1c7, 3.1, 440, 0.36);
    D3D.scene.add(starLight);
    const rimLight = new THREE.DirectionalLight(0x93c5fd, 0.75);
    rimLight.position.set(-18, 12, -22);
    D3D.scene.add(rimLight);

    D3D.starUniforms = {
      uTime: { value: 0 },
      uColor: { value: new THREE.Color("#fff1c7") },
      uSpotColor: { value: new THREE.Color("#b45309") },
      uSpotStrength: { value: 0.16 },
      uGranScale: { value: 3.8 },
      uSeed: { value: 1.0 },
      uDim: { value: 1.0 },
    };
    const starMat = new THREE.ShaderMaterial({
      uniforms: D3D.starUniforms,
      vertexShader: `varying vec3 vNormal; varying vec3 vViewPos; varying vec3 vPos;
        void main(){ vPos=position; vec4 mv=modelViewMatrix*vec4(position,1.0); vViewPos=-mv.xyz; vNormal=normalize(normalMatrix*normal); gl_Position=projectionMatrix*mv; }`,
      fragmentShader: `uniform float uTime; uniform vec3 uColor; uniform vec3 uSpotColor; uniform float uSpotStrength; uniform float uGranScale; uniform float uSeed; uniform float uDim;
        varying vec3 vNormal; varying vec3 vViewPos; varying vec3 vPos;
        float hash(vec3 p){ p=fract(p*0.3183099+0.1); p*=17.0; return fract(p.x*p.y*p.z*(p.x+p.y+p.z)); }
        float noise(vec3 x){ vec3 i=floor(x); vec3 f=fract(x); f=f*f*(3.0-2.0*f);
          return mix(mix(mix(hash(i),hash(i+vec3(1,0,0)),f.x),mix(hash(i+vec3(0,1,0)),hash(i+vec3(1,1,0)),f.x),f.y),
                     mix(mix(hash(i+vec3(0,0,1)),hash(i+vec3(1,0,1)),f.x),mix(hash(i+vec3(0,1,1)),hash(i+vec3(1,1,1)),f.x),f.y),f.z); }
        void main(){ vec3 N=normalize(vNormal), V=normalize(vViewPos); float mu=clamp(dot(N,V),0.0,1.0);
          float ld=1.0-0.44*(1.0-mu)-0.18*pow(1.0-mu,2.0);
          vec3 sp=vPos*uGranScale+vec3(uSeed*0.13,uSeed*0.29,uSeed*0.07);
          float gran=0.84+0.26*noise(sp+vec3(uTime*0.18,-uTime*0.12,uTime*0.09));
          float spotNoise=noise(vPos*1.45+vec3(uSeed*0.41,uSeed*0.17,0.0));
          float spotMask=smoothstep(0.68-uSpotStrength*0.35, 0.84, spotNoise)*uSpotStrength;
          vec3 surf=mix(uColor*ld*gran, uSpotColor*ld, spotMask);
          float rim=pow(1.0-mu,2.3)*0.28; gl_FragColor=vec4((surf+uColor*rim)*(1.22*uDim),1.0); }`
    });
    D3D.starMesh = new THREE.Mesh(new THREE.SphereGeometry(2.6, 48, 36), starMat);
    D3D.scene.add(D3D.starMesh);

    D3D.coronaInner = new THREE.Sprite(new THREE.SpriteMaterial({
      map: makeCoronaTexture("#fff1c7", false), color: 0xfff1c7, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, opacity: 0.82
    }));
    D3D.coronaInner.scale.set(2.6 * 4.4, 2.6 * 4.4, 1);
    D3D.scene.add(D3D.coronaInner);

    D3D.coronaOuter = new THREE.Sprite(new THREE.SpriteMaterial({
      map: makeCoronaTexture("#60a5fa", true), color: 0x93c5fd, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, opacity: 0.34
    }));
    D3D.coronaOuter.scale.set(2.6 * 8.2, 2.6 * 8.2, 1);
    D3D.scene.add(D3D.coronaOuter);

    const buildStars = (count) => {
      const g = new THREE.BufferGeometry();
      const pos = new Float32Array(count * 3);
      for (let i = 0; i < count; i++) {
        const r = 140 + Math.random() * 520, th = Math.random() * Math.PI * 2, ph = Math.acos(2 * Math.random() - 1);
        pos[i * 3] = r * Math.sin(ph) * Math.cos(th); pos[i * 3 + 1] = r * Math.cos(ph); pos[i * 3 + 2] = r * Math.sin(ph) * Math.sin(th);
      }
      g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
      return new THREE.Points(g, new THREE.PointsMaterial({ size: 1.25, color: 0xe2e8f0, transparent: true, opacity: 0.85 }));
    };
    D3D.starfieldHi = buildStars(1400); D3D.starfieldLo = buildStars(400); D3D.starfieldLo.visible = false;
    D3D.scene.add(D3D.starfieldHi); D3D.scene.add(D3D.starfieldLo);

    D3D.orbitGroup = new THREE.Group(); D3D.scene.add(D3D.orbitGroup);
    D3D.solarGroup = new THREE.Group(); D3D.solarGroup.visible = false; D3D.scene.add(D3D.solarGroup);

    // Optional Cinematic Backlit Crescent Showcase (toggleable via #btn-showcase-toggle)
    D3D.ORBITAL_LOOK_AT = D3D.HERO_LOOK_AT.clone();
    D3D.ORBITAL_CAM_POS = D3D.HERO_CAM_POS.clone();
    D3D.SHOWCASE_LOOK_AT = new THREE.Vector3(-1.2, -0.3, 0.0);
    D3D.SHOWCASE_CAM_POS = new THREE.Vector3(-1.2, 1.2, 22.0);
    D3D.heroGroup = new THREE.Group();
    D3D.heroGroup.visible = false;
    D3D.scene.add(D3D.heroGroup);

    const heroPlanetMat = new THREE.MeshStandardMaterial({
      map: makeEarthTexture(), roughness: 0.56, metalness: 0.08, emissive: new THREE.Color(0x06101c), emissiveIntensity: 0.42,
    });
    D3D.heroPlanetMesh = new THREE.Mesh(new THREE.SphereGeometry(6.1, 48, 36), heroPlanetMat);
    D3D.heroPlanetMesh.position.set(3.9, 0.35, 1.2);
    D3D.heroGroup.add(D3D.heroPlanetMesh);

    const atmosMat = new THREE.ShaderMaterial({
      transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.BackSide,
      uniforms: { uGlowColor: { value: new THREE.Color(0xe0f2fe) } },
      vertexShader: `varying vec3 vNormal; varying vec3 vView; void main(){ vec4 mv=modelViewMatrix*vec4(position,1.0); vView=-mv.xyz; vNormal=normalize(normalMatrix*normal); gl_Position=projectionMatrix*mv; }`,
      fragmentShader: `uniform vec3 uGlowColor; varying vec3 vNormal; varying vec3 vView; void main(){ float f=pow(0.75-dot(normalize(vNormal),normalize(vView)),3.0); gl_FragColor=vec4(uGlowColor, clamp(f,0.0,0.95)); }`
    });
    const atmosMesh = new THREE.Mesh(new THREE.SphereGeometry(6.62, 48, 36), atmosMat);
    atmosMesh.position.copy(D3D.heroPlanetMesh.position);
    D3D.heroGroup.add(atmosMesh);

    const ringPts = [];
    for (let i = 0; i <= 160; i++) {
      const a = (i / 160) * Math.PI * 2;
      ringPts.push(new THREE.Vector3(9.4 * Math.cos(a), 0, 9.4 * Math.sin(a)));
    }
    const heroRing = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints(ringPts),
      new THREE.LineBasicMaterial({ color: 0xe2e8f0, transparent: true, opacity: 0.38 })
    );
    heroRing.position.copy(D3D.heroPlanetMesh.position);
    heroRing.rotation.set(0.55, 0.25, -0.45);
    D3D.heroGroup.add(heroRing);

    const fgMoon = new THREE.Mesh(
      new THREE.SphereGeometry(1.25, 32, 24),
      new THREE.MeshStandardMaterial({ map: loadRealTexture("moon.jpg"), roughness: 0.78 })
    );
    fgMoon.position.set(2.3, -3.5, 7.6);
    D3D.heroGroup.add(fgMoon);

    const bgMoon = new THREE.Mesh(
      new THREE.SphereGeometry(0.72, 24, 18),
      new THREE.MeshStandardMaterial({ map: loadRealTexture("saturn.jpg"), roughness: 0.72 })
    );
    bgMoon.position.set(-2.2, 2.3, -2.0);
    const bgMoonRing = new THREE.Mesh(
      new THREE.RingGeometry(1.05, 1.48, 40),
      new THREE.MeshBasicMaterial({ color: 0xcbd5e1, side: THREE.DoubleSide, transparent: true, opacity: 0.38 })
    );
    bgMoonRing.rotation.set(1.2, 0.3, -0.35);
    bgMoon.add(bgMoonRing);
    D3D.heroGroup.add(bgMoon);

    const heroBackLight = new THREE.PointLight(0xfffbeb, 8.8, 95, 0.5);
    heroBackLight.position.set(-2.5, 5.2, -5.5);
    D3D.heroGroup.add(heroBackLight);
    D3D.heroShowcase = false;

    wireDesktopControls();
    window.addEventListener("resize", onDesktopResize);
    requestAnimationFrame(animateDesktop);
  }

  function onDesktopResize() {
    if (!D3D.renderer || !D3D.camera) return;
    const c = document.getElementById("webgl-container");
    const w = c.clientWidth || 1280, h = c.clientHeight || 760;
    D3D.camera.aspect = w / h;
    D3D.camera.updateProjectionMatrix();
    D3D.renderer.setSize(w, h);
  }

  function updateDesktopScene(payload) {
    initDesktop3D();
    D3D.payload = payload;
    const STAR = payload.star || {};
    const PLANETS = payload.planets || [];
    const SOLAR = payload.solar_system || { orbits: [], earth_vis_exag: 0.28, earth_vis_true: 0.05 };
    const TELEM = payload.telemetry || { pr_auc: "0.932", stars_cached: "40", recovery: "98.9%" };

    document.getElementById("rail-prauc").textContent = TELEM.pr_auc;
    document.getElementById("rail-stars").textContent = TELEM.stars_cached;
    document.getElementById("rail-rec").textContent = TELEM.recovery;
    document.getElementById("hdr-star-title").textContent = `${STAR.name} · ${PLANETS.length} Signals`;

    const sp = spectralProfileFromTeff(STAR.teff_k);
    const seed = starSeedFromId(STAR.catalog_id || STAR.name || APP.starKey);
    D3D.starUniforms.uColor.value.set(sp.color);
    D3D.starUniforms.uSpotColor.value.set(sp.spotColor);
    D3D.starUniforms.uSpotStrength.value = sp.spotStrength;
    D3D.starUniforms.uGranScale.value = sp.granScale;
    D3D.starUniforms.uSeed.value = seed;
    D3D.starUniforms.uDim.value = 1.0;

    const starScale = Math.max(0.68, Math.min(1.45, Math.pow(Number(STAR.radius_solar || STAR.r_star_solar || 1.0), 0.35)));
    D3D.starMesh.scale.setScalar(starScale);
    D3D.coronaInner.material.map = makeCoronaTexture(sp.cInner, false);
    D3D.coronaInner.material.color.set(sp.cInner);
    D3D.coronaInner.material.needsUpdate = true;
    D3D.coronaInner.scale.set(2.6 * 4.4 * starScale * sp.cScale, 2.6 * 4.4 * starScale * sp.cScale, 1);

    D3D.coronaOuter.material.map = makeCoronaTexture(sp.cOuter, true);
    D3D.coronaOuter.material.color.set(sp.cOuter);
    D3D.coronaOuter.material.needsUpdate = true;
    D3D.coronaOuter.scale.set(2.6 * 8.2 * starScale * sp.cScale, 2.6 * 8.2 * starScale * sp.cScale, 1);

    D3D.starfieldHi.rotation.set((seed % 100) * 0.031, (seed % 360) * 0.017, (seed % 47) * 0.021);
    D3D.starfieldLo.rotation.copy(D3D.starfieldHi.rotation);

    // Clear previous orbits, planets, HZ, solar system
    D3D.orbitGroup.clear();
    D3D.solarGroup.clear();
    if (D3D.hzMesh) D3D.scene.remove(D3D.hzMesh);
    D3D.planetEntries = [];
    D3D.clickableMeshes = [D3D.starMesh];
    D3D.autoPins = [];
    D3D.solarLabels = [];
    D3D.isBinarySystem = PLANETS.some(p => p.is_eb_companion);
    D3D.orbitGroup.rotation.set(String(STAR.name || "").includes("TOI-700") ? 0.24 : 0.0, 0.0, String(STAR.name || "").includes("TOI-700") ? 0.14 : 0.0);

    const hzG = new THREE.RingGeometry(STAR.hz_inner_scene || 8, STAR.hz_outer_scene || 12, 96);
    hzG.rotateX(-Math.PI / 2);
    D3D.hzMesh = new THREE.Mesh(hzG, new THREE.MeshBasicMaterial({ color: 0x10b981, side: THREE.DoubleSide, transparent: true, opacity: 0.12, depthWrite: false }));
    D3D.hzMesh.visible = D3D.state.showHZ;
    D3D.scene.add(D3D.hzMesh);

    (SOLAR.orbits || []).forEach((orb, idx) => {
      const pts = [];
      for (let i = 0; i <= 128; i++) {
        const a = (i / 128) * Math.PI * 2;
        pts.push(new THREE.Vector3(orb.scene_radius * Math.sin(a), 0, orb.scene_radius * Math.cos(a)));
      }
      const line = new THREE.Line(
        new THREE.BufferGeometry().setFromPoints(pts),
        new THREE.LineDashedMaterial({ color: new THREE.Color(orb.color_hex || "#94a3b8"), dashSize: 0.65, gapSize: 0.45, transparent: true, opacity: 0.65 })
      );
      line.computeLineDistances();
      D3D.solarGroup.add(line);
      const ang = 0.6 + idx * 0.55;
      D3D.solarLabels.push({ label: `${orb.name} (${orb.au.toFixed(2)} AU)`, worldPos: new THREE.Vector3(orb.scene_radius * Math.sin(ang), 0.15, orb.scene_radius * Math.cos(ang)) });
    });
    D3D.earthRefMesh = new THREE.Mesh(
      new THREE.SphereGeometry(1.0, 28, 20),
      new THREE.MeshStandardMaterial({ map: makeEarthTexture(), roughness: 0.55, metalness: 0.05 })
    );
    D3D.earthRefMesh.scale.setScalar(D3D.state.trueScale ? SOLAR.earth_vis_true : SOLAR.earth_vis_exag);
    D3D.solarGroup.add(D3D.earthRefMesh);

    PLANETS.forEach((p, idx) => {
      const rOrb = Number(p.scene_orbit_radius || 6);
      const yTilt = Number(p.impact_parameter || 0) * (STAR.star_vis_radius || 2.6) * 0.85;
      const pts = [];
      for (let i = 0; i <= 140; i++) {
        const ang = (i / 140) * Math.PI * 2;
        pts.push(new THREE.Vector3(rOrb * Math.sin(ang), yTilt * Math.cos(ang), rOrb * Math.cos(ang)));
      }
      const orbitLine = new THREE.Line(
        new THREE.BufferGeometry().setFromPoints(pts),
        new THREE.LineBasicMaterial({ color: new THREE.Color(p.color_hex || "#38bdf8"), transparent: true, opacity: 0.72 })
      );
      D3D.orbitGroup.add(orbitLine);

      const tex = getPlanetTextureForBody(p, idx);
      const mat = p.is_eb_companion ? new THREE.MeshBasicMaterial({ map: tex, color: 0xffb36b }) : new THREE.MeshStandardMaterial({ map: tex, roughness: 0.58, metalness: 0.08 });
      const mesh = new THREE.Mesh(new THREE.SphereGeometry(1.0, 32, 24), mat);
      mesh.scale.setScalar(D3D.state.trueScale ? p.vis_radius_true : p.vis_radius_exag);
      mesh.userData = { kind: "planet", planetIdx: idx };
      D3D.orbitGroup.add(mesh);
      D3D.clickableMeshes.push(mesh);

      let ebHalo = null;
      if (p.is_eb_companion) {
        ebHalo = new THREE.Mesh(new THREE.RingGeometry(1.22, 1.48, 36), new THREE.MeshBasicMaterial({ color: 0xef4444, side: THREE.DoubleSide, transparent: true, opacity: 0.85 }));
        mesh.add(ebHalo);
      }
      D3D.planetEntries.push({ data: p, mesh, ebHalo });

      (p.gates || []).filter(g => g.flagged).forEach((g, gi) => {
        const ang = 0.35 + gi * 0.55 + idx * 0.4;
        D3D.autoPins.push({
          label: `[${g.severity}] ${g.name}`, category: g.severity === "HARD" ? "hard" : "soft",
          worldPos: new THREE.Vector3(rOrb * Math.sin(ang), 0.7 + gi * 0.35, rOrb * Math.cos(ang)),
          title: `${g.name} (${g.severity})`, detail: g.reason, planetIdx: idx,
        });
      });
    });

    D3D.state.focusedIdx = PLANETS.length > 0 ? 0 : -1;
    D3D.state.simDays = PLANETS.length > 0 ? 0.24 * Number(PLANETS[0].period_days || 1) : 0;
    D3D.state.selectedPin = null;
    D3D.state.observerMode = false;
    D3D.state.tourActive = false;
    document.getElementById("tour-banner").style.display = "none";
    document.getElementById("lc-dock").classList.remove("visible");
    if (D3D.state.dockVisible) document.getElementById("cmd-dock").classList.remove("hidden");
    document.getElementById("btn-observer").classList.remove("active");
    document.getElementById("btn-hero-observer").classList.remove("active");

    setHeroShowcaseMode(false);
    startFlyTo(D3D.HERO_CAM_POS, D3D.HERO_LOOK_AT, false);
    renderDesktopHUD();
    rebuildOverlayNodes();
  }

  function setHeroShowcaseMode(on) {
    D3D.heroShowcase = !!on;
    if (D3D.heroGroup) D3D.heroGroup.visible = D3D.heroShowcase;
    if (D3D.orbitGroup) D3D.orbitGroup.visible = (!D3D.heroShowcase) && D3D.state.showOrbits;
    if (D3D.hzMesh) D3D.hzMesh.visible = (!D3D.heroShowcase) && D3D.state.showHZ;
    if (D3D.heroShowcase && D3D.heroPlanetMesh && D3D.planetEntries.length > 0) {
      D3D.heroPlanetMesh.material.map = getPlanetTextureForBody(D3D.planetEntries[D3D.state.focusedIdx >= 0 ? D3D.state.focusedIdx : 0].data, 0);
      D3D.heroPlanetMesh.material.needsUpdate = true;
    }
    if (D3D.starMesh) {
      const pos = D3D.heroShowcase ? new THREE.Vector3(0.4, 4.2, -6.2) : new THREE.Vector3(0, 0, 0);
      D3D.starMesh.position.copy(pos);
      D3D.coronaInner.position.copy(pos);
      D3D.coronaOuter.position.copy(pos);
    }
    const tb = document.getElementById("time-bar");
    if (tb) tb.style.display = D3D.state.observerMode ? "flex" : "none";
    const sBtn = document.getElementById("btn-showcase-toggle");
    if (sBtn) {
      sBtn.classList.toggle("active", D3D.heroShowcase);
      sBtn.textContent = D3D.heroShowcase ? "🛰 Orbital View" : "🪐 Showcase";
    }
  }

  function startFlyTo(camPos, lookAtPos, observerFlag) {
    D3D.state.flyTargetPos = camPos.clone();
    D3D.state.flyTargetLook = lookAtPos.clone();
    D3D.state.observerMode = !!observerFlag;
    document.getElementById("btn-observer").classList.toggle("active", D3D.state.observerMode);
    document.getElementById("btn-hero-observer").classList.toggle("active", D3D.state.observerMode);
    if (D3D.state.observerMode) {
      setHeroShowcaseMode(false);
      document.getElementById("cmd-dock").classList.add("hidden");
      document.getElementById("lc-dock").classList.add("visible");
    } else {
      document.getElementById("lc-dock").classList.remove("visible");
      if (D3D.state.dockVisible) document.getElementById("cmd-dock").classList.remove("hidden");
    }
  }

  function flyToPlanet(idx) {
    if (idx < 0 || idx >= D3D.planetEntries.length) return;
    setHeroShowcaseMode(false);
    D3D.state.focusedIdx = idx;
    const ent = D3D.planetEntries[idx];
    const pPos = ent.mesh.position.clone();
    const radial = pPos.clone().normalize();
    if (radial.lengthSq() < 0.01) radial.set(0, 0, 1);
    const dist = Math.max(4.5, Number(ent.data.scene_orbit_radius || 6) * 0.42);
    startFlyTo(pPos.clone().addScaledVector(radial, dist).add(new THREE.Vector3(0, dist * 0.38, 0)), pPos, false);
    renderDesktopHUD();
  }

  function activateObserverView() {
    const idx = D3D.state.focusedIdx >= 0 ? D3D.state.focusedIdx : 0;
    if (idx < D3D.planetEntries.length) {
      const p = D3D.planetEntries[idx].data;
      const dist = Math.max(Number(p.scene_orbit_radius || 6) + 14.0, 26.0);
      startFlyTo(new THREE.Vector3(0, 0, dist), new THREE.Vector3(0, 0, 0), true);
      const curPhase = ((D3D.state.simDays / Math.max(Number(p.period_days || 1), 1e-4)) % 1 + 1) % 1;
      if (curPhase > 0.08 && curPhase < 0.90) D3D.state.simDays = 0.96 * Number(p.period_days || 1);
    }
  }

  function renderDesktopHUD() {
    if (!D3D.payload) return;
    const STAR = D3D.payload.star || {};
    const PLANETS = D3D.payload.planets || [];
    const idx = D3D.state.focusedIdx;

    document.getElementById("card1-star").textContent = (STAR.name + (STAR.catalog_id ? " · " + STAR.catalog_id : "")).toUpperCase();
    document.getElementById("card1-status").textContent = PLANETS.length > 0 ? `● READY (${PLANETS.length} SIGNALS)` : "● NO SIGNALS";
    document.getElementById("card3-count").textContent = String(PLANETS.length);

    const plist = document.getElementById("planets-list");
    plist.innerHTML = PLANETS.map((p, i) => `
      <div class="planet-item ${i === idx ? "selected" : ""}" data-pidx="${i}">
        <div style="display:flex;justify-content:space-between;font-size:11.5px;font-weight:700;">
          <span><span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${p.color_hex};margin-right:6px;"></span>${p.name}</span>
          <span style="color:${p.color_hex};font-family:var(--font-mono);">${Number(p.calibrated_score).toFixed(0)}</span>
        </div>
        <div style="font-size:10px;color:#94a3b8;font-family:var(--font-mono);margin-top:2px;">P=${Number(p.period_days).toFixed(3)}d · ${Number(p.depth_ppm).toFixed(0)} ppm · ${p.verdict}</div>
      </div>
    `).join("") || "<div style='color:#94a3b8;font-size:11px;'>No periodic signals above SDE 7.5.</div>";
    plist.querySelectorAll(".planet-item").forEach(n => n.addEventListener("click", () => flyToPlanet(Number(n.dataset.pidx))));

    const insp = document.getElementById("inspector-card");
    if (idx >= 0 && idx < PLANETS.length) {
      const p = PLANETS[idx], phys = p.physical || {};
      const gates = p.gates || [];
      const flaggedN = gates.filter(g => g.flagged).length;
      document.getElementById("card1-gates").textContent = `${gates.length - flaggedN}/${gates.length || 5} GATES`;
      document.getElementById("card2-period-tag").textContent = `P ${Number(p.period_days).toFixed(2)} D`;
      document.getElementById("card2-name").textContent = p.name;
      document.getElementById("card2-class").textContent = `${phys.size_class || ""} · ${phys.rp_rearth ?? "—"} R⊕`;
      const card2Img = document.getElementById("card2-bg-img");
      if (card2Img) {
        const sk = String(APP.starKey || "");
        if (sk === "TOI-700") card2Img.src = "/assets/news/toi-700.jpg";
        else if (sk === "Kepler-90") card2Img.src = "/assets/news/kepler-90.jpg";
        else if (sk.startsWith("EB-Impostor") || p.is_eb_companion) card2Img.src = "/assets/news/eb-impostor.jpg";
        else if (p.body_type === "sub_neptune") card2Img.src = "/assets/news/toi-700.jpg";
        else card2Img.src = "/assets/news/kepler-10b.jpg";
      }
      document.getElementById("tl-sde").textContent = `SDE ${Number(p.sde).toFixed(1)}`;
      document.getElementById("tl-gates").textContent = flaggedN > 0 ? `5 Physics Gates · ${flaggedN} FLAGGED` : "5 Physics Gates · 5/5 PASS";
      document.getElementById("tl-gate-dot").className = "tl-node" + (flaggedN > 0 ? " warn" : "");
      document.getElementById("tl-score-sub").textContent = `Calibrated AI: ${Number(p.calibrated_score).toFixed(0)}/100 · ${p.verdict}`;
      insp.innerHTML = `<strong>${p.name}</strong> (${p.verdict})<br/>Rp: ${phys.rp_rearth ?? "—"} R⊕ · a: ${phys.a_au ?? "—"} AU · Teq: ${phys.teq_k ?? "—"} K`;
    } else {
      document.getElementById("card1-gates").textContent = "0 SIGNALS";
      document.getElementById("card2-period-tag").textContent = "—";
      document.getElementById("card2-name").textContent = "No Transit Candidate Detected";
      document.getElementById("card2-class").textContent = "Sub-Threshold · 0 Signals";
      document.getElementById("tl-sde").textContent = "0 SIGNALS";
      document.getElementById("tl-gates").textContent = "0 Signals Above SNR Threshold";
      document.getElementById("tl-gate-dot").className = "tl-node muted";
      document.getElementById("tl-score-sub").textContent = "Sub-threshold light curve";
      insp.innerHTML = "No periodic transit candidates detected above SNR/SDE threshold.";
    }
  }

  function rebuildOverlayNodes() {
    const layer = document.getElementById("labels-layer");
    layer.innerHTML = "";
    D3D.overlayPool = [];
    if (!D3D.payload) return;
    if (D3D.state.solarCompare) {
      D3D.solarLabels.forEach(sl => {
        const div = document.createElement("div"); div.className = "pin-marker solar"; div.textContent = sl.label;
        layer.appendChild(div);
        D3D.overlayPool.push({ kind: "solar", el: div, getWorld: () => sl.worldPos });
      });
      const ediv = document.createElement("div"); ediv.className = "pin-marker solar"; ediv.textContent = "⊕ Earth Ref (1.0 R⊕)";
      layer.appendChild(ediv);
      D3D.overlayPool.push({ kind: "solar", el: ediv, getWorld: () => D3D.earthRefMesh.position.clone().add(new THREE.Vector3(0, 0.75, 0)) });
    }
    D3D.autoPins.forEach(pin => {
      const div = document.createElement("div"); div.className = "pin-marker " + pin.category; div.textContent = "📌 " + pin.label;
      layer.appendChild(div);
      D3D.overlayPool.push({ kind: "pin", el: div, getWorld: () => pin.worldPos });
    });
  }

  function wireDesktopControls() {
    document.getElementById("btn-reset").addEventListener("click", () => { setHeroShowcaseMode(false); startFlyTo(D3D.ORBITAL_CAM_POS, D3D.ORBITAL_LOOK_AT, false); });
    const scToggle = document.getElementById("btn-showcase-toggle");
    if (scToggle) {
      scToggle.addEventListener("click", () => {
        const next = !D3D.heroShowcase;
        setHeroShowcaseMode(next);
        if (next) startFlyTo(D3D.SHOWCASE_CAM_POS, D3D.SHOWCASE_LOOK_AT, false);
        else startFlyTo(D3D.ORBITAL_CAM_POS, D3D.ORBITAL_LOOK_AT, false);
      });
    }
    document.getElementById("btn-top").addEventListener("click", () => { setHeroShowcaseMode(false); startFlyTo(new THREE.Vector3(0, 52, 0.01), new THREE.Vector3(0, 0, 0), false); });
    document.getElementById("btn-edge").addEventListener("click", () => { setHeroShowcaseMode(false); startFlyTo(new THREE.Vector3(0, 0.4, 42), new THREE.Vector3(0, 0, 0), false); });
    document.getElementById("btn-observer").addEventListener("click", activateObserverView);
    document.getElementById("btn-hero-observer").addEventListener("click", activateObserverView);
    document.getElementById("btn-hero-anatomy").addEventListener("click", () => switchView("anatomy"));
    const scrollBtn = document.getElementById("btn-scroll-explore");
    if (scrollBtn) scrollBtn.addEventListener("click", () => document.getElementById("news-gallery").scrollIntoView({ behavior: "smooth" }));

    const togglePlay = () => {
      D3D.state.playing = !D3D.state.playing;
      document.getElementById("btn-play").textContent = D3D.state.playing ? "⏸ Pause" : "▶ Play";
      document.getElementById("btn-hero-play").textContent = D3D.state.playing ? "❚❚" : "▶";
    };
    document.getElementById("btn-play").addEventListener("click", togglePlay);
    document.getElementById("btn-hero-play").addEventListener("click", togglePlay);

    const drawer = document.getElementById("controls-drawer");
    document.getElementById("btn-drawer-toggle").addEventListener("click", () => drawer.classList.toggle("closed"));
    document.getElementById("btn-drawer-close").addEventListener("click", () => drawer.classList.add("closed"));
    document.getElementById("btn-card2-inspect").addEventListener("click", () => drawer.classList.remove("closed"));
    document.getElementById("btn-tl-open").addEventListener("click", () => drawer.classList.remove("closed"));

    document.getElementById("btn-dock-toggle").addEventListener("click", () => {
      D3D.state.dockVisible = !D3D.state.dockVisible;
      document.getElementById("cmd-dock").classList.toggle("hidden", !D3D.state.dockVisible || D3D.state.observerMode);
    });
    document.getElementById("btn-show-cmddock").addEventListener("click", () => {
      D3D.state.observerMode = false; D3D.state.dockVisible = true;
      document.getElementById("lc-dock").classList.remove("visible");
      document.getElementById("cmd-dock").classList.remove("hidden");
    });

    const toggleSolar = (flag) => {
      D3D.state.solarCompare = !!flag;
      if (D3D.state.solarCompare) { setHeroShowcaseMode(false); startFlyTo(new THREE.Vector3(-1.55, 13.5, 30.5), new THREE.Vector3(-1.55, -0.5, 0), false); }
      D3D.solarGroup.visible = D3D.state.solarCompare;
      document.getElementById("chk-solarsystem").checked = D3D.state.solarCompare;
      const b = document.getElementById("btn-solar-card");
      b.classList.toggle("active", D3D.state.solarCompare);
      b.textContent = D3D.state.solarCompare ? "SOLAR SCALE: ON" : "SOLAR SCALE  ↗";
      rebuildOverlayNodes();
    };
    document.getElementById("chk-solarsystem").addEventListener("change", e => toggleSolar(e.target.checked));
    document.getElementById("btn-solar-card").addEventListener("click", () => toggleSolar(!D3D.state.solarCompare));
    document.getElementById("chk-orbits").addEventListener("change", e => { D3D.state.showOrbits = e.target.checked; D3D.orbitGroup.visible = D3D.state.showOrbits; });
    document.getElementById("chk-hz").addEventListener("change", e => { D3D.state.showHZ = e.target.checked; if (D3D.hzMesh) D3D.hzMesh.visible = D3D.state.showHZ; });
    document.getElementById("chk-labels").addEventListener("change", e => { D3D.state.showLabels = e.target.checked; });
    document.getElementById("chk-pins").addEventListener("change", e => { D3D.state.showPins = e.target.checked; });
    document.getElementById("chk-truescale").addEventListener("change", e => {
      D3D.state.trueScale = e.target.checked;
      D3D.planetEntries.forEach(ent => ent.mesh.scale.setScalar(D3D.state.trueScale ? ent.data.vis_radius_true : ent.data.vis_radius_exag));
    });
    document.getElementById("chk-lowpower").addEventListener("change", e => {
      D3D.state.lowPower = e.target.checked;
      D3D.coronaInner.visible = !D3D.state.lowPower; D3D.coronaOuter.visible = !D3D.state.lowPower;
      D3D.starfieldHi.visible = !D3D.state.lowPower; D3D.starfieldLo.visible = D3D.state.lowPower;
    });

    const tourBanner = document.getElementById("tour-banner");
    const runTourStep = (step) => {
      if (step >= 4) { D3D.state.tourActive = false; tourBanner.style.display = "none"; startFlyTo(D3D.HERO_CAM_POS, D3D.HERO_LOOK_AT, false); return; }
      D3D.state.tourStep = step; D3D.state.tourElapsed = 0;
      document.getElementById("tour-step-lbl").textContent = `TOUR · ${step + 1}/4`;
      const STAR = (D3D.payload && D3D.payload.star) || {};
      const P0 = (D3D.payload && D3D.payload.planets && D3D.payload.planets[0]) || null;
      if (step === 0) { startFlyTo(D3D.HERO_CAM_POS, D3D.HERO_LOOK_AT, false); document.getElementById("tour-caption").textContent = `System Overview — ${STAR.name} (${STAR.spectral_class})`; }
      if (step === 1) { if (P0) flyToPlanet(0); document.getElementById("tour-caption").textContent = P0 ? `Focused Target: ${P0.name} · P=${Number(P0.period_days).toFixed(3)}d` : "No signals"; }
      if (step === 2) { activateObserverView(); document.getElementById("tour-caption").textContent = "Observer View (Earth's POV) — Live synchronized transit dimming"; }
      if (step === 3) { startFlyTo(D3D.HERO_CAM_POS, D3D.HERO_LOOK_AT, false); document.getElementById("tour-caption").textContent = "5 Physics Gates & Calibrated AI Score Complete"; }
    };
    document.getElementById("btn-hero-tour").addEventListener("click", () => {
      D3D.state.tourActive = !D3D.state.tourActive;
      tourBanner.style.display = D3D.state.tourActive ? "flex" : "none";
      if (D3D.state.tourActive) runTourStep(0);
    });
    document.getElementById("btn-tour-pause").addEventListener("click", () => { D3D.state.tourPaused = !D3D.state.tourPaused; });
    document.getElementById("btn-tour-skip").addEventListener("click", () => runTourStep(D3D.state.tourStep + 1));
    document.getElementById("btn-tour-exit").addEventListener("click", () => { D3D.state.tourActive = false; tourBanner.style.display = "none"; });

    document.getElementById("speed-slider").addEventListener("input", e => {
      const mult = Math.pow(10, (Number(e.target.value) / 100) * 5.0);
      D3D.state.speedDaysPerSec = mult / 86400.0;
      document.getElementById("speed-readout").textContent = `${Math.round(mult).toLocaleString()}×`;
    });
    document.getElementById("phase-slider").addEventListener("input", e => {
      const p = D3D.planetEntries[D3D.state.focusedIdx]?.data; if (!p) return;
      D3D.state.playing = false;
      document.getElementById("btn-play").textContent = "▶ Play";
      document.getElementById("btn-hero-play").textContent = "▶";
      const ph = Number(e.target.value) / 1000;
      const per = Math.max(Number(p.period_days || 1), 1e-4);
      D3D.state.simDays = ph * per;
    });
    document.getElementById("btn-next-transit").addEventListener("click", () => {
      const p = D3D.planetEntries[D3D.state.focusedIdx]?.data; if (!p) return;
      const per = Math.max(Number(p.period_days), 1e-4);
      D3D.state.simDays = (Math.floor(D3D.state.simDays / per) + 0.97) * per;
    });
  }

  let lastD3DTs = performance.now();
  const projVec = new THREE.Vector3();
  function animateDesktop(now) {
    requestAnimationFrame(animateDesktop);
    const dt = Math.min((now - lastD3DTs) / 1000, 0.08); lastD3DTs = now;
    if (APP.view !== "desktop" || document.hidden || !D3D.heroInView || !D3D.renderer) return;

    if (D3D.state.playing) D3D.state.simDays += dt * D3D.state.speedDaysPerSec;
    if (D3D.state.tourActive && !D3D.state.tourPaused) {
      D3D.state.tourElapsed += dt;
      if (D3D.state.tourElapsed > 5.0) document.getElementById("btn-tour-skip").click();
    }
    if (D3D.heroPlanetMesh && D3D.heroShowcase) D3D.heroPlanetMesh.rotation.y += dt * 0.04;
    D3D.starUniforms.uTime.value += dt;
    D3D.starMesh.rotation.y += dt * 0.08;
    D3D.starfieldHi.rotation.y += dt * 0.004;

    D3D.planetEntries.forEach((ent, ei) => {
      const p = ent.data, per = Math.max(Number(p.period_days || 1), 1e-4);
      const ph = ((D3D.state.simDays / per) % 1 + 1) % 1;
      const ang = ph * Math.PI * 2;
      const rOrb = Number(p.scene_orbit_radius || 6);
      const yB = Number(p.impact_parameter || 0) * 2.6 * 0.85 * Math.cos(ang);
      ent.mesh.position.set(rOrb * Math.sin(ang), yB, rOrb * Math.cos(ang));
      ent.mesh.rotation.y += dt * 0.12;
      if (ent.ebHalo) ent.ebHalo.lookAt(D3D.camera.position);
      if (ei === 0 && D3D.isBinarySystem) {
        const bx = -0.95 * Math.sin(ang), bz = -0.95 * Math.cos(ang);
        D3D.starMesh.position.set(bx, 0, bz);
        D3D.coronaInner.position.set(bx, 0, bz);
        D3D.coronaOuter.position.set(bx, 0, bz);
      }
    });
    if (!D3D.isBinarySystem && !D3D.heroShowcase) {
      D3D.starMesh.position.set(0, 0, 0);
      D3D.coronaInner.position.set(0, 0, 0);
      D3D.coronaOuter.position.set(0, 0, 0);
    }

    if (D3D.state.solarCompare && D3D.earthRefMesh && D3D.planetEntries[D3D.state.focusedIdx]) {
      const fp = D3D.planetEntries[D3D.state.focusedIdx].mesh.position;
      D3D.earthRefMesh.position.set(fp.x + 1.45, fp.y + 0.1, fp.z + 0.4);
    }

    if (D3D.state.flyTargetPos && D3D.state.flyTargetLook) {
      D3D.camera.position.lerp(D3D.state.flyTargetPos, 0.08);
      D3D.controls.target.lerp(D3D.state.flyTargetLook, 0.08);
      if (D3D.camera.position.distanceTo(D3D.state.flyTargetPos) < 0.08) {
        D3D.state.flyTargetPos = null; D3D.state.flyTargetLook = null;
      }
    }
    D3D.controls.update();

    // Update Radar, Light Curve & Callout
    const c = document.getElementById("webgl-container");
    const callout = document.getElementById("planet-callout");
    if (D3D.planetEntries[D3D.state.focusedIdx]) {
      const ent = D3D.planetEntries[D3D.state.focusedIdx];
      const p = ent.data;
      const ph = ((D3D.state.simDays / Math.max(Number(p.period_days || 1), 1e-4)) % 1 + 1) % 1;
      document.getElementById("phase-slider").value = Math.round(ph * 1000);
      document.getElementById("phase-readout").textContent = ph.toFixed(3);
      document.getElementById("days-readout").textContent = D3D.state.simDays.toFixed(2) + " d";

      const anchorPos = (D3D.heroShowcase && D3D.heroPlanetMesh)
        ? D3D.heroPlanetMesh.position.clone().add(new THREE.Vector3(2.2, 1.5, 2.2))
        : ent.mesh.position;
      projVec.copy(anchorPos).project(D3D.camera);
      if (projVec.z < 1) {
        const sx = (projVec.x * 0.5 + 0.5) * c.clientWidth;
        const sy = (-projVec.y * 0.5 + 0.5) * c.clientHeight;
        document.getElementById("callout-name").textContent = String(p.name).toUpperCase();
        document.getElementById("callout-sub").textContent = `PERIOD ${Number(p.period_days).toFixed(2)} D · ${Number(p.depth_ppm).toFixed(0)} PPM`;
        callout.style.left = sx + "px"; callout.style.top = sy + "px"; callout.style.display = "block";
      } else callout.style.display = "none";

      drawObserverLc(p, ph);
    } else {
      callout.style.display = "none";
      D3D.starUniforms.uDim.value = 1.0;
    }

    D3D.overlayPool.forEach(item => {
      const vis = item.kind === "solar" ? D3D.state.solarCompare : D3D.state.showPins;
      if (!vis) { item.el.style.display = "none"; return; }
      projVec.copy(item.getWorld()).project(D3D.camera);
      if (projVec.z >= 1) { item.el.style.display = "none"; return; }
      item.el.style.display = "block";
      item.el.style.left = ((projVec.x * 0.5 + 0.5) * c.clientWidth) + "px";
      item.el.style.top = ((-projVec.y * 0.5 + 0.5) * c.clientHeight) + "px";
    });

    drawDesktopRadar();
    D3D.renderer.render(D3D.scene, D3D.camera);
  }

  function drawDesktopRadar() {
    const cv = document.getElementById("radar-canvas"); if (!cv) return;
    const ctx = cv.getContext("2d"), W = cv.width, H = cv.height, cx = W / 2, cy = H / 2, maxR = Math.min(cx, cy) - 5;
    ctx.clearRect(0, 0, W, H);
    ctx.strokeStyle = "rgba(255,255,255,0.08)"; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(cx - maxR, cy); ctx.lineTo(cx + maxR, cy); ctx.moveTo(cx, cy - maxR); ctx.lineTo(cx, cy + maxR); ctx.stroke();
    for (let r = 1; r <= 3; r++) { ctx.strokeStyle = "rgba(203,213,225,0.18)"; ctx.beginPath(); ctx.arc(cx, cy, (maxR * r) / 3, 0, Math.PI * 2); ctx.stroke(); }
    const sg = ctx.createRadialGradient(cx, cy, 1, cx, cy, 9);
    sg.addColorStop(0, "#ffffff"); sg.addColorStop(0.5, "rgba(209,250,229,0.55)"); sg.addColorStop(1, "rgba(16,185,129,0)");
    ctx.fillStyle = sg; ctx.beginPath(); ctx.arc(cx, cy, 9, 0, Math.PI * 2); ctx.fill();
    const maxS = D3D.planetEntries.reduce((m, e) => Math.max(m, Number(e.data.scene_orbit_radius || 10)), 10);
    D3D.planetEntries.forEach((e, i) => {
      const rr = Math.max(9, (Number(e.data.scene_orbit_radius || 6) / maxS) * maxR);
      const ang = (((D3D.state.simDays / Math.max(Number(e.data.period_days || 1), 1e-4)) % 1 + 1) % 1) * Math.PI * 2;
      const px = cx + rr * Math.sin(ang), py = cy + rr * Math.cos(ang);
      const col = e.data.color_hex || "#6ee7b7";
      if (i === D3D.state.focusedIdx) {
        ctx.fillStyle = "rgba(110, 231, 183, 0.25)";
        ctx.beginPath(); ctx.arc(px, py, 6.2, 0, Math.PI * 2); ctx.fill();
      }
      ctx.fillStyle = col;
      ctx.beginPath(); ctx.arc(px, py, i === D3D.state.focusedIdx ? 3.4 : 2.3, 0, Math.PI * 2); ctx.fill();
    });
  }

  function drawObserverLc(p, ph01) {
    const cv = document.getElementById("lc-canvas"); if (!cv) return;
    const ctx = cv.getContext("2d"), W = cv.width, H = cv.height;
    ctx.clearRect(0, 0, W, H);
    const lc = p.lightcurve || {}, xs = lc.phase_shifted || [], ys = lc.model_flux || [];
    if (!xs.length) return;
    const minY = Math.min(...ys), pad = Math.max((1 - minY) * 0.25, 0.00015), yLo = minY - pad, yHi = 1.0002 + pad * 0.5;
    const toX = ph => 36 + ((ph + 0.15) / 1.0) * (W - 50);
    const toY = fl => H - 15 - ((fl - yLo) / Math.max(yHi - yLo, 1e-6)) * (H - 25);
    ctx.strokeStyle = p.color_hex || "#38bdf8"; ctx.lineWidth = 2; ctx.beginPath();
    xs.forEach((x, i) => { if (i === 0) ctx.moveTo(toX(x), toY(ys[i])); else ctx.lineTo(toX(x), toY(ys[i])); });
    ctx.stroke();
    const phS = ph01 > 0.85 ? ph01 - 1.0 : ph01;
    let curF = 1.0;
    for (let i = 0; i < xs.length - 1; i++) if (phS >= xs[i] && phS <= xs[i + 1]) { curF = ys[i]; break; }
    ctx.fillStyle = "#fff"; ctx.beginPath(); ctx.arc(toX(phS), toY(curF), 4.5, 0, Math.PI * 2); ctx.fill();
    const dip = (1 - curF) * 1e6;
    document.getElementById("lc-flux-txt").textContent = `Flux: ${curF.toFixed(6)} (${(-dip).toFixed(0)} ppm)`;
    document.getElementById("lc-event-txt").textContent = dip > 20 ? "IN TRANSIT (Dimming Star)" : "Out of transit";
  }

  async function loadNewsGallery() {
    const res = await fetch("/api/news");
    const data = await res.json();
    const grid = document.getElementById("news-gallery");
    grid.innerHTML = (data.items || []).map(item => `
      <div class="glass-panel news-card" style="background:${item.gradient};">
        <div>
          ${item.image ? `<div class="news-media"><img src="${item.image}" alt="${item.title}" loading="lazy" /><span class="news-credit">${item.image_credit || "NASA / JPL"}</span></div>` : ""}
          <div class="news-tag">${item.tag}</div>
          <div class="news-title">${item.title}</div>
          <div class="news-desc">${item.summary}</div>
        </div>
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
          <span style="font-size:10px;font-family:var(--font-mono);color:${item.accent};font-weight:700;">${item.metric}</span>
          <button class="btn-pill" data-news-star="${item.star_key}">Inspect ↗</button>
        </div>
      </div>
    `).join("");
    grid.querySelectorAll("[data-news-star]").forEach(btn => {
      btn.addEventListener("click", () => jumpToAnalysis("workbench", btn.dataset.newsStar));
    });
  }

  // ==================== ANATOMY 8-CHAPTER ASTROPHYSICS SIMULATOR ====================
  const ANAT = {
    ch1: { playing: true, phase: 0.0, rp: 0.12, b: 0.15, ars: 11.0, ld: true, periodDays: 4.0, hasSignal: true, isEB: false, starKey: "Kepler-10", starCore: "#fffbeb", starColor: "#fbbf24", starEdge: "#92400e" },
    ch2: { u1: 0.42, u2: 0.24, b: 0.15, rp: 0.12, band: "kepler", starColor: "#fbbf24", starKey: "Kepler-10" },
    ch3: { mode: "fixed", fwhm: 2.0, rap: 3.0, sky: 25, fStar: 25000, mission: "Kepler", starKey: "Kepler-10", jitterT: 0 },
    ch4: { mode: "live_star", ncomp: 4, drift: 1.0, seed: 101, candDepthFrac: 0.025, hasSignal: true },
    ch5: { sw: 600, sr: 320, seed: 202, starMode: true, starKey: "Kepler-10", empRms: null, starBeta: 1.2 },
    ch6: { mode: "live_star", seed: 303, t: 0 },
    ch7: { mode: "exact", dpSec: 0.0, ttvMin: 0.0, starMode: true, starKey: "Kepler-10", cand: null, nEpochs: 40, sigmaT0Min: 0.6, sigmaPMin: 0.14, baseline: 229 },
  };
  const ANAT_DIRTY = { ch1: true, ch2: true, ch3: true, ch4: true, ch5: true, ch6: true, ch7: true };
  const ANAT_VIS = { ch1: true, ch6: true };
  window._markAnatAllDirty = () => {
    Object.keys(ANAT_DIRTY).forEach(k => { ANAT_DIRTY[k] = true; });
  };

  function hashKeySeed(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return Math.abs(h) % 100000 + 1;
  }

  function computeStarNoiseStats(resp) {
    const flux = resp?.star_data?.clean_series?.flux || [];
    if (flux.length < 16) {
      return { madPpm: 400, empRms: [400, 290, 210, 155, 118, 92, 74] };
    }
    const sorted = [...flux].filter(Number.isFinite).sort((a, b) => a - b);
    const med = sorted[Math.floor(sorted.length / 2)] || 1.0;
    const devs = sorted.map(v => Math.abs(v - med)).sort((a, b) => a - b);
    const madPpm = Math.max(20, 1.4826 * (devs[Math.floor(devs.length / 2)] || 0.0002) * 1e6);
    const bins = [1, 2, 4, 8, 16, 32, 64];
    const empRms = bins.map(n => {
      const means = [];
      for (let i = 0; i + n <= flux.length; i += n) {
        let s = 0, cnt = 0;
        for (let j = 0; j < n; j++) {
          const v = flux[i + j];
          if (Number.isFinite(v)) { s += v; cnt++; }
        }
        if (cnt > 0) means.push(s / cnt);
      }
      if (means.length < 3) return madPpm / Math.sqrt(n);
      const mAvg = means.reduce((a, b) => a + b, 0) / means.length;
      const variance = means.reduce((a, b) => a + (b - mAvg) * (b - mAvg), 0) / means.length;
      return Math.max(8, Math.sqrt(variance) * 1e6);
    });
    return { madPpm, empRms };
  }

  function syncAnatomyToStar() {
    if (!APP.starResp) return;
    const { star_key, star_meta, star_data, blind_meta, mission_profile } = APP.starResp;
    const cands = star_data?.candidates || [];
    const cand = cands[APP.selectedCandIdx] || cands[0] || null;
    const mission = mission_profile?.mission || "Kepler";
    const displayStar = blind_meta ? star_key : (star_data?.label || star_key);
    const baseline = Number(star_data?.time_span_days || mission_profile?.baseline_days || 0);
    const noiseStats = computeStarNoiseStats(APP.starResp);

    const bStar = document.getElementById("anat-banner-star");
    const bDet = document.getElementById("anat-banner-detail");
    if (bStar) bStar.textContent = displayStar;
    if (bDet) bDet.textContent = `${mission} · ${star_meta?.catalog_id || star_key} · ${cands.length} Detected Signal(s)`;

    const teff = Number(star_meta?.teff_k || 5778);
    if (teff < 3900) { ANAT.ch1.starCore = "#ffd5c2"; ANAT.ch1.starColor = "#ff5a2a"; ANAT.ch1.starEdge = "#7f1d1d"; }
    else if (teff < 5200) { ANAT.ch1.starCore = "#fff3db"; ANAT.ch1.starColor = "#fb923c"; ANAT.ch1.starEdge = "#9a3412"; }
    else if (teff < 6000) { ANAT.ch1.starCore = "#fffbeb"; ANAT.ch1.starColor = "#fbbf24"; ANAT.ch1.starEdge = "#92400e"; }
    else { ANAT.ch1.starCore = "#ffffff"; ANAT.ch1.starColor = "#bfdbfe"; ANAT.ch1.starEdge = "#1d4ed8"; }

    // Ch1: Transit Geometry
    ANAT.ch1.starKey = displayStar;
    if (cand) {
      ANAT.ch1.hasSignal = true;
      ANAT.ch1.rp = Math.max(0.005, Math.min(0.50, Number(cand.rp_rs || cand.physical?.rp_rs || 0.04)));
      ANAT.ch1.b = Math.max(0.0, Math.min(1.05, Number(cand.impact_parameter ?? 0.15)));
      ANAT.ch1.ars = Math.max(2.5, Math.min(90.0, Number(cand.a_rs || cand.physical?.a_rs || 11.0)));
      ANAT.ch1.periodDays = Math.max(0.2, Number(cand.period || 4.0));
      ANAT.ch1.isEB = Boolean(cand.physical?.is_eb_companion);
    } else {
      ANAT.ch1.hasSignal = false;
      ANAT.ch1.rp = 0.0; ANAT.ch1.b = 0.0; ANAT.ch1.ars = 11.0; ANAT.ch1.periodDays = 0; ANAT.ch1.isEB = false;
    }

    const rEl = document.getElementById("ch1-rp"), bEl = document.getElementById("ch1-b"), aEl = document.getElementById("ch1-ars");
    if (rEl) {
      rEl.value = String(Math.min(50, Math.max(0, Math.round(ANAT.ch1.rp * 100))));
      document.getElementById("ch1-rp-val").textContent = ANAT.ch1.rp > 0 && ANAT.ch1.rp < 0.03 ? ANAT.ch1.rp.toFixed(3) : ANAT.ch1.rp.toFixed(2);
    }
    if (bEl) { bEl.value = String(Math.round(ANAT.ch1.b * 100)); document.getElementById("ch1-b-val").textContent = ANAT.ch1.b.toFixed(2); }
    if (aEl) { aEl.value = String(Math.min(900, Math.max(25, Math.round(ANAT.ch1.ars * 10)))); document.getElementById("ch1-ars-val").textContent = ANAT.ch1.ars.toFixed(1); }
    const arsLbl = document.getElementById("ch1-ars-label");
    if (arsLbl) {
      arsLbl.textContent = ANAT.ch1.hasSignal && ANAT.ch1.periodDays > 0
        ? `Scaled Orbit a / R★ (P = ${ANAT.ch1.periodDays.toFixed(2)} d)`
        : "Scaled Orbit a / R★ (No Signal)";
    }

    // Ch2: Limb Darkening
    ANAT.ch2.starKey = displayStar;
    ANAT.ch2.starColor = ANAT.ch1.starColor;
    if (teff < 4200) { ANAT.ch2.band = "nir"; ANAT.ch2.u1 = 0.24; ANAT.ch2.u2 = 0.36; }
    else if (mission === "TESS") { ANAT.ch2.band = "nir"; ANAT.ch2.u1 = 0.28; ANAT.ch2.u2 = 0.29; }
    else { ANAT.ch2.band = "kepler"; ANAT.ch2.u1 = 0.42; ANAT.ch2.u2 = 0.24; }
    ANAT.ch2.b = cand ? Math.max(0, Math.min(0.85, Number(cand.impact_parameter ?? 0.15))) : 0.15;
    ANAT.ch2.rp = cand ? Math.max(0.005, Math.min(0.45, Number(cand.rp_rs || cand.physical?.rp_rs || 0.12))) : 0;
    document.querySelectorAll("[data-ch2-band]").forEach(x => x.classList.toggle("active", x.dataset.ch2Band === ANAT.ch2.band));
    const u1El = document.getElementById("ch2-u1"), u2El = document.getElementById("ch2-u2"), b2El = document.getElementById("ch2-b");
    if (u1El) { u1El.value = String(Math.round(ANAT.ch2.u1 * 100)); document.getElementById("ch2-u1-val").textContent = ANAT.ch2.u1.toFixed(2); }
    if (u2El) { u2El.value = String(Math.round(ANAT.ch2.u2 * 100)); document.getElementById("ch2-u2-val").textContent = ANAT.ch2.u2.toFixed(2); }
    if (b2El) { b2El.value = String(Math.round(ANAT.ch2.b * 100)); document.getElementById("ch2-b-val").textContent = ANAT.ch2.b.toFixed(2); }

    // Ch3: Aperture & Seeing
    ANAT.ch3.starKey = displayStar;
    ANAT.ch3.mission = mission;
    ANAT.ch3.mode = "fixed";
    if (mission === "TESS") {
      ANAT.ch3.fwhm = 2.6; ANAT.ch3.rap = 3.9;
      ANAT.ch3.sky = Math.min(95, Math.max(25, Math.round(noiseStats.madPpm / 35)));
      ANAT.ch3.fStar = Math.max(6000, Math.round(35000 / Math.max(0.4, noiseStats.madPpm / 400)));
    } else {
      ANAT.ch3.fwhm = 1.8; ANAT.ch3.rap = 2.7;
      ANAT.ch3.sky = Math.min(85, Math.max(12, Math.round(noiseStats.madPpm / 22)));
      ANAT.ch3.fStar = Math.max(8000, Math.round(40000 / Math.max(0.3, noiseStats.madPpm / 250)));
    }
    document.querySelectorAll("[data-ch3-mode]").forEach(x => x.classList.toggle("active", x.dataset.ch3Mode === "fixed"));
    const fwEl = document.getElementById("ch3-fwhm"), rapEl = document.getElementById("ch3-rap"), skyEl = document.getElementById("ch3-sky");
    if (fwEl) { fwEl.value = String(Math.round(ANAT.ch3.fwhm * 10)); document.getElementById("ch3-fwhm-val").textContent = ANAT.ch3.fwhm.toFixed(1) + " px"; }
    if (rapEl) { rapEl.value = String(Math.round(ANAT.ch3.rap * 10)); document.getElementById("ch3-rap-val").textContent = ANAT.ch3.rap.toFixed(1) + " px"; }
    if (skyEl) {
      skyEl.value = String(ANAT.ch3.sky);
      document.getElementById("ch3-sky-val").textContent = ANAT.ch3.sky < 35 ? "Low (Dark)" : (ANAT.ch3.sky < 70 ? "Moderate (Twilight)" : "High (Full Moon)");
    }

    // Ch4: Differential & Detrend (default to live_star)
    ANAT.ch4.hasSignal = Boolean(cand);
    ANAT.ch4.candDepthFrac = cand ? Math.min(0.12, Math.max(0.0002, Number(cand.depth_ppm || 0) / 1e6)) : 0;
    ANAT.ch4.mode = "live_star";
    document.querySelectorAll("[data-ch4-mode]").forEach(x => x.classList.toggle("active", x.dataset.ch4Mode === "live_star"));

    // Ch5: White vs Red Noise
    const swEst = Math.round(Math.max(20, Math.min(2500, noiseStats.madPpm)));
    const rms16 = noiseStats.empRms[4] || (swEst / 4);
    const empBeta = Math.max(1.0, rms16 / Math.max(1, (noiseStats.empRms[0] || swEst) / 4));
    const starBeta = cand ? Math.max(1.0, Number(cand.beta_red_noise || empBeta)) : empBeta;
    const srEst = Math.round(Math.max(0, Math.min(2500, Math.sqrt(Math.max(0, rms16 * rms16 - (swEst * swEst) / 16)))));
    ANAT.ch5.starMode = true;
    ANAT.ch5.starKey = displayStar;
    ANAT.ch5.sw = swEst;
    ANAT.ch5.sr = srEst;
    ANAT.ch5.empRms = noiseStats.empRms;
    ANAT.ch5.starBeta = starBeta;
    document.querySelectorAll("[data-ch5-preset]").forEach(x => x.classList.remove("active"));
    const swEl = document.getElementById("ch5-sw"), srEl = document.getElementById("ch5-sr");
    if (swEl) { swEl.value = String(swEst); document.getElementById("ch5-sw-val").textContent = swEst + " ppm"; }
    if (srEl) { srEl.value = String(srEst); document.getElementById("ch5-sr-val").textContent = srEst + " ppm"; }

    // Ch6: MCMC & Impostors
    ANAT.ch6.mode = "live_star";
    ANAT.ch6.seed = hashKeySeed(star_key);
    document.querySelectorAll("[data-ch6-mode]").forEach(x => x.classList.toggle("active", x.dataset.ch6Mode === "live_star"));

    // Ch7: O - C & TTVs
    ANAT.ch7.starMode = true;
    ANAT.ch7.starKey = displayStar;
    ANAT.ch7.cand = cand;
    ANAT.ch7.baseline = baseline;
    if (cand) {
      ANAT.ch7.nEpochs = Math.max(4, Math.min(60, Math.round(cand.expected_transits || (baseline / Math.max(cand.period, 0.2)))));
      ANAT.ch7.dpSec = 0;
      ANAT.ch7.ttvMin = cands.length >= 2 ? Number(((cands.length - 1) * 2.2).toFixed(1)) : 0;
      ANAT.ch7.sigmaT0Min = Math.max(0.25, Math.min(10, ((cand.duration_hours_err || 0.05) * 60) / Math.max(2, Math.sqrt(cand.snr || 10))));
      ANAT.ch7.sigmaPMin = Math.max(0.01, Math.min(0.6, (cand.period_err || 1e-4) * 1440));
      const active7 = ANAT.ch7.ttvMin > 0 ? "ttv" : "exact";
      ANAT.ch7.mode = active7;
      document.querySelectorAll("[data-ch7-mode]").forEach(x => x.classList.toggle("active", x.dataset.ch7Mode === active7));
    } else {
      ANAT.ch7.nEpochs = 0; ANAT.ch7.dpSec = 0; ANAT.ch7.ttvMin = 0; ANAT.ch7.mode = "exact";
      document.querySelectorAll("[data-ch7-mode]").forEach(x => x.classList.toggle("active", x.dataset.ch7Mode === "exact"));
    }
    const dpEl = document.getElementById("ch7-dp"), ttvEl = document.getElementById("ch7-ttv");
    if (dpEl) { dpEl.value = String(Math.round(ANAT.ch7.dpSec)); document.getElementById("ch7-dp-val").textContent = ANAT.ch7.dpSec.toFixed(1) + " s"; }
    if (ttvEl) { ttvEl.value = String(Math.round(ANAT.ch7.ttvMin)); document.getElementById("ch7-ttv-val").textContent = ANAT.ch7.ttvMin.toFixed(1) + " min"; }

    // Bridge Buttons
    const b1 = document.getElementById("bridge-ch1"); if (b1) b1.textContent = `Inspect ${displayStar} in Workbench →`;
    const b2 = document.getElementById("bridge-ch2"); if (b2) b2.textContent = `Inspect ${displayStar} Fit in Workbench →`;
    const b4 = document.getElementById("bridge-ch4"); if (b4) b4.textContent = `Compare ${displayStar} Detrending →`;
    const b5 = document.getElementById("bridge-ch5"); if (b5) b5.textContent = `Inspect ${displayStar} Pont β →`;
    const b6 = document.getElementById("bridge-ch6"); if (b6) b6.textContent = `Audit ${displayStar} in Workbench →`;
    const b7 = document.getElementById("bridge-ch7"); if (b7) b7.textContent = `Explore ${displayStar} in Workbench →`;

    // Ch8: Formulas & Sources live star values
    const rhoStr = Number(star_meta?.density_g_cm3 || 1.41).toFixed(3);
    const f1 = document.getElementById("ch8-f1");
    if (f1) {
      f1.innerHTML = cand
        ? `δ ≈ (Rp/R★)² · ρ★ ≈ (3π / GP²) · (a/R★)³<br><span style="color:#7dd3fc;">${displayStar}: δ = ${cand.depth_ppm.toFixed(1)} ppm · ρ★ = ${rhoStr} g/cm³ · a/R★ = ${cand.a_rs.toFixed(2)}</span>`
        : `δ ≈ (Rp/R★)² · ρ★ ≈ (3π / GP²) · (a/R★)³<br><span style="color:#94a3b8;">${displayStar}: 0 signals detected · ρ★ = ${rhoStr} g/cm³ · ${baseline.toFixed(1)} d baseline</span>`;
    }
    const f2 = document.getElementById("ch8-f2");
    if (f2) {
      f2.innerHTML = cand
        ? `I(μ)/I(1) = 1 − u₁(1 − μ) − u₂(1 − μ)²<br><span style="color:#7dd3fc;">${displayStar} (${teff.toFixed(0)} K · ${mission}): u₁ = ${ANAT.ch2.u1.toFixed(2)}, u₂ = ${ANAT.ch2.u2.toFixed(2)} · T₁₄ = ${cand.duration_hours.toFixed(2)} h</span>`
        : `I(μ)/I(1) = 1 − u₁(1 − μ) − u₂(1 − μ)²<br><span style="color:#94a3b8;">${displayStar} (${teff.toFixed(0)} K · ${mission}): u₁ = ${ANAT.ch2.u1.toFixed(2)}, u₂ = ${ANAT.ch2.u2.toFixed(2)} · 0 transits</span>`;
    }
    const f3 = document.getElementById("ch8-f3");
    if (f3) {
      f3.innerHTML = cand
        ? `β = σ_obs(N) / (σ₁ / √N) · σ_depth,red = β · σ_depth,white<br><span style="color:#7dd3fc;">${displayStar}: β = ${starBeta.toFixed(2)}× · σ_w ≈ ${swEst} ppm · σ_depth = ±${cand.depth_ppm_err.toFixed(1)} ppm</span>`
        : `β = σ_obs(N) / (σ₁ / √N) · σ_depth,red = β · σ_depth,white<br><span style="color:#94a3b8;">${displayStar}: β = ${starBeta.toFixed(2)}× · σ_w ≈ ${swEst} ppm · ${Number(star_data?.n_points || 0).toLocaleString()} cadences</span>`;
    }
    const f4 = document.getElementById("ch8-f4");
    if (f4) {
      f4.innerHTML = cand
        ? `T_c(E) = T₀ + E·P · σ_C(E) = √(σ_T₀² + (E·σ_P)²)<br><span style="color:#7dd3fc;">${displayStar}: T₀ = ${cand.t0.toFixed(4)} d · P = ${cand.period.toFixed(5)} d · ${cand.ml.final_verdict} (${cand.ml.calibrated_score.toFixed(0)}/100)</span>`
        : `T_c(E) = T₀ + E·P · σ_C(E) = √(σ_T₀² + (E·σ_P)²)<br><span style="color:#94a3b8;">${displayStar}: No ephemeris · 0/0 candidates · ${mission} (${baseline.toFixed(1)} d)</span>`;
    }

    if (typeof window._updateCh6Panels === "function") window._updateCh6Panels();
    window._markAnatAllDirty();
  }

  function setupAnatomy() {
    const railSteps = document.querySelectorAll("#anatomy-rail .rail-step");
    railSteps.forEach(st => st.addEventListener("click", () => {
      document.getElementById(st.dataset.target).scrollIntoView({ behavior: "smooth", block: "start" });
    }));
    const obs = new IntersectionObserver((entries) => {
      entries.forEach(ent => {
        if (ent.isIntersecting) {
          railSteps.forEach(s => s.classList.toggle("active", s.dataset.target === ent.target.id));
        }
      });
    }, { threshold: 0.35 });
    const visObs = new IntersectionObserver((entries) => {
      entries.forEach(ent => {
        if (ent.target.id in ANAT_VIS) {
          ANAT_VIS[ent.target.id] = ent.isIntersecting;
          if (ent.isIntersecting) ANAT_DIRTY[ent.target.id] = true;
        }
      });
    }, { threshold: 0.01 });
    ["ch1", "ch2", "ch3", "ch4", "ch5", "ch6", "ch7", "ch8"].forEach(id => {
      const el = document.getElementById(id);
      if (el) {
        obs.observe(el);
        if (id in ANAT_VIS) visObs.observe(el);
      }
    });

    // Ch1: Transit Geometry
    const syncCh1Inputs = () => {
      document.getElementById("ch1-rp").value = Math.min(50, Math.max(0, Math.round(ANAT.ch1.rp * 100)));
      document.getElementById("ch1-rp-val").textContent = ANAT.ch1.rp > 0 && ANAT.ch1.rp < 0.03 ? ANAT.ch1.rp.toFixed(3) : ANAT.ch1.rp.toFixed(2);
      document.getElementById("ch1-b").value = Math.min(105, Math.max(0, Math.round(ANAT.ch1.b * 100)));
      document.getElementById("ch1-b-val").textContent = ANAT.ch1.b.toFixed(2);
      document.getElementById("ch1-ars").value = Math.min(900, Math.max(25, Math.round(ANAT.ch1.ars * 10)));
      document.getElementById("ch1-ars-val").textContent = ANAT.ch1.ars.toFixed(1);
      const arsLbl = document.getElementById("ch1-ars-label");
      if (arsLbl) {
        arsLbl.textContent = ANAT.ch1.hasSignal && ANAT.ch1.periodDays > 0
          ? `Scaled Orbit a / R★ (P = ${ANAT.ch1.periodDays.toFixed(2)} d)`
          : "Scaled Orbit a / R★ (No Signal)";
      }
    };
    document.getElementById("ch1-play").addEventListener("click", e => {
      ANAT.ch1.playing = !ANAT.ch1.playing;
      e.target.textContent = ANAT.ch1.playing ? "⏸ Pause" : "▶ Play";
      ANAT_DIRTY.ch1 = true;
    });
    document.querySelectorAll("[data-ch1-preset]").forEach(b => b.addEventListener("click", () => {
      const p = b.dataset.ch1Preset;
      ANAT.ch1.hasSignal = true;
      if (ANAT.ch1.periodDays <= 0) ANAT.ch1.periodDays = 4.0;
      if (p === "central") { ANAT.ch1.rp = 0.10; ANAT.ch1.b = 0.0; ANAT.ch1.ars = 11.0; }
      else if (p === "jupiter") { ANAT.ch1.rp = 0.14; ANAT.ch1.b = 0.25; ANAT.ch1.ars = 8.5; }
      else if (p === "grazing") { ANAT.ch1.rp = 0.16; ANAT.ch1.b = 0.94; ANAT.ch1.ars = 10.0; }
      else if (p === "degen") { ANAT.ch1.rp = 0.14; ANAT.ch1.b = 0.78; ANAT.ch1.ars = 6.2; }
      syncCh1Inputs();
      ANAT_DIRTY.ch1 = true;
    }));
    document.getElementById("ch1-pos").addEventListener("input", e => {
      ANAT.ch1.playing = false; document.getElementById("ch1-play").textContent = "▶ Play";
      ANAT.ch1.phase = Number(e.target.value) / 1000;
      document.getElementById("ch1-pos-val").textContent = ANAT.ch1.phase.toFixed(2);
      ANAT_DIRTY.ch1 = true;
    });
    document.getElementById("ch1-rp").addEventListener("input", e => {
      ANAT.ch1.rp = Number(e.target.value) / 100;
      ANAT.ch1.hasSignal = ANAT.ch1.rp > 0;
      if (ANAT.ch1.hasSignal && ANAT.ch1.periodDays <= 0) ANAT.ch1.periodDays = 4.0;
      syncCh1Inputs(); ANAT_DIRTY.ch1 = true;
    });
    document.getElementById("ch1-b").addEventListener("input", e => { ANAT.ch1.b = Number(e.target.value) / 100; syncCh1Inputs(); ANAT_DIRTY.ch1 = true; });
    document.getElementById("ch1-ars").addEventListener("input", e => { ANAT.ch1.ars = Number(e.target.value) / 10; syncCh1Inputs(); ANAT_DIRTY.ch1 = true; });
    document.getElementById("ch1-ld").addEventListener("change", e => { ANAT.ch1.ld = e.target.checked; ANAT_DIRTY.ch1 = true; });

    // Ch2: Limb Darkening
    const syncCh2 = () => {
      document.getElementById("ch2-u1").value = Math.round(ANAT.ch2.u1 * 100);
      document.getElementById("ch2-u1-val").textContent = ANAT.ch2.u1.toFixed(2);
      document.getElementById("ch2-u2").value = Math.round(ANAT.ch2.u2 * 100);
      document.getElementById("ch2-u2-val").textContent = ANAT.ch2.u2.toFixed(2);
      document.getElementById("ch2-b").value = Math.min(85, Math.max(0, Math.round(ANAT.ch2.b * 100)));
      document.getElementById("ch2-b-val").textContent = ANAT.ch2.b.toFixed(2);
      ANAT_DIRTY.ch2 = true;
    };
    document.querySelectorAll("[data-ch2-band]").forEach(b => b.addEventListener("click", () => {
      const m = b.dataset.ch2Band;
      ANAT.ch2.band = m;
      if (ANAT.ch2.rp <= 0) ANAT.ch2.rp = 0.12;
      document.querySelectorAll("[data-ch2-band]").forEach(x => x.classList.toggle("active", x === b));
      if (m === "uniform") { ANAT.ch2.u1 = 0.0; ANAT.ch2.u2 = 0.0; }
      else if (m === "blue") { ANAT.ch2.u1 = 0.66; ANAT.ch2.u2 = 0.14; }
      else if (m === "kepler") { ANAT.ch2.u1 = 0.42; ANAT.ch2.u2 = 0.24; }
      else if (m === "nir") { ANAT.ch2.u1 = 0.18; ANAT.ch2.u2 = 0.20; }
      syncCh2();
    }));
    document.getElementById("ch2-u1").addEventListener("input", e => { ANAT.ch2.u1 = Number(e.target.value) / 100; syncCh2(); });
    document.getElementById("ch2-u2").addEventListener("input", e => { ANAT.ch2.u2 = Number(e.target.value) / 100; syncCh2(); });
    document.getElementById("ch2-b").addEventListener("input", e => { ANAT.ch2.b = Number(e.target.value) / 100; syncCh2(); });

    // Ch3: Aperture & Seeing
    const syncCh3 = () => {
      document.getElementById("ch3-fwhm-val").textContent = ANAT.ch3.fwhm.toFixed(1) + " px";
      document.getElementById("ch3-rap").value = Math.round(ANAT.ch3.rap * 10);
      document.getElementById("ch3-rap-val").textContent = ANAT.ch3.rap.toFixed(1) + " px";
      const skyTxt = ANAT.ch3.sky < 35 ? "Low (Dark)" : (ANAT.ch3.sky < 70 ? "Moderate (Twilight)" : "High (Full Moon)");
      document.getElementById("ch3-sky-val").textContent = skyTxt;
      ANAT_DIRTY.ch3 = true;
    };
    document.querySelectorAll("[data-ch3-mode]").forEach(b => b.addEventListener("click", () => {
      ANAT.ch3.mode = b.dataset.ch3Mode;
      document.querySelectorAll("[data-ch3-mode]").forEach(x => x.classList.toggle("active", x === b));
      if (ANAT.ch3.mode === "adaptive") { ANAT.ch3.rap = Number((1.5 * ANAT.ch3.fwhm).toFixed(1)); }
      syncCh3();
    }));
    document.getElementById("ch3-opt-btn").addEventListener("click", () => {
      ANAT.ch3.rap = Number((1.45 * ANAT.ch3.fwhm).toFixed(1));
      syncCh3();
    });
    document.getElementById("ch3-fwhm").addEventListener("input", e => {
      ANAT.ch3.fwhm = Number(e.target.value) / 10;
      if (ANAT.ch3.mode === "adaptive") ANAT.ch3.rap = Number((1.5 * ANAT.ch3.fwhm).toFixed(1));
      syncCh3();
    });
    document.getElementById("ch3-rap").addEventListener("input", e => {
      ANAT.ch3.mode = "fixed";
      document.querySelectorAll("[data-ch3-mode]").forEach(x => x.classList.toggle("active", x.dataset.ch3Mode === "fixed"));
      ANAT.ch3.rap = Number(e.target.value) / 10;
      syncCh3();
    });
    document.getElementById("ch3-sky").addEventListener("input", e => { ANAT.ch3.sky = Number(e.target.value); syncCh3(); });

    // Ch4: Differential Photometry & Detrending
    document.querySelectorAll("[data-ch4-mode]").forEach(b => b.addEventListener("click", () => {
      ANAT.ch4.mode = b.dataset.ch4Mode;
      document.querySelectorAll("[data-ch4-mode]").forEach(x => x.classList.toggle("active", x === b));
      ANAT_DIRTY.ch4 = true;
    }));
    document.getElementById("ch4-ncomp").addEventListener("input", e => {
      ANAT.ch4.ncomp = Number(e.target.value);
      document.getElementById("ch4-ncomp-val").textContent = `${ANAT.ch4.ncomp} star${ANAT.ch4.ncomp > 1 ? "s" : ""}`;
      ANAT_DIRTY.ch4 = true;
    });
    document.getElementById("ch4-drift").addEventListener("input", e => {
      ANAT.ch4.drift = Number(e.target.value) / 100;
      document.getElementById("ch4-drift-val").textContent = ANAT.ch4.drift.toFixed(1) + "×";
      ANAT_DIRTY.ch4 = true;
    });
    document.getElementById("ch4-newnight").addEventListener("click", () => { ANAT.ch4.seed = Math.floor(Math.random() * 10000); ANAT_DIRTY.ch4 = true; });

    // Ch5: White vs Red Noise
    const syncCh5 = () => {
      document.getElementById("ch5-sw").value = Math.min(2500, Math.max(20, ANAT.ch5.sw));
      document.getElementById("ch5-sw-val").textContent = ANAT.ch5.sw + " ppm";
      document.getElementById("ch5-sr").value = Math.min(2500, Math.max(0, ANAT.ch5.sr));
      document.getElementById("ch5-sr-val").textContent = ANAT.ch5.sr + " ppm";
      ANAT_DIRTY.ch5 = true;
    };
    document.querySelectorAll("[data-ch5-preset]").forEach(b => b.addEventListener("click", () => {
      const m = b.dataset.ch5Preset;
      ANAT.ch5.starMode = false;
      document.querySelectorAll("[data-ch5-preset]").forEach(x => x.classList.toggle("active", x === b));
      if (m === "space") { ANAT.ch5.sw = 180; ANAT.ch5.sr = 25; }
      else if (m === "ground") { ANAT.ch5.sw = 600; ANAT.ch5.sr = 320; }
      else { ANAT.ch5.sw = 750; ANAT.ch5.sr = 920; }
      syncCh5();
    }));
    document.getElementById("ch5-sw").addEventListener("input", e => { ANAT.ch5.starMode = false; ANAT.ch5.sw = Number(e.target.value); syncCh5(); });
    document.getElementById("ch5-sr").addEventListener("input", e => { ANAT.ch5.starMode = false; ANAT.ch5.sr = Number(e.target.value); syncCh5(); });
    document.getElementById("ch5-reseed").addEventListener("click", () => { ANAT.ch5.seed = Math.floor(Math.random() * 10000); ANAT_DIRTY.ch5 = true; });

    // Ch6: MCMC & Vetting Gates + SHAP
    const updateCh6Panels = () => {
      const m = ANAT.ch6.mode;
      const cands = APP.starResp?.star_data?.candidates || [];
      const cand = cands[APP.selectedCandIdx] || cands[0] || null;
      if (m === "live_star") {
        if (!cand) {
          document.getElementById("ch6-gates").innerHTML = `<span class="gate-chip">0 Signals Above Threshold</span>`;
          document.getElementById("ch6-shap-bars").innerHTML = `<div style="font-size:11.5px;color:#94a3b8;">No periodic transit detected above SDE 7.5 for this star.</div>`;
          const rEl = document.getElementById("ch6-status-readout");
          rEl.textContent = "0 SIGNALS · Sub-Threshold";
          rEl.style.color = "#94a3b8";
          return;
        }
        const gates = cand.vetting?.gates || [];
        document.getElementById("ch6-gates").innerHTML = gates.map(x => `<span class="gate-chip ${x.flagged ? (x.severity === "HARD" ? "hard" : "soft") : ""}">[${x.severity}] ${x.name}</span>`).join("");
        const sh = Object.entries(cand.ml?.shap_values || {}).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).slice(0, 4);
        const maxS = Math.max(0.1, ...sh.map(x => Math.abs(x[1])));
        document.getElementById("ch6-shap-bars").innerHTML = sh.map(([k, v]) => `
          <div style="font-size:11px;display:flex;align-items:center;gap:8px;">
            <span style="width:118px;font-family:var(--font-mono);color:#cbd5e1;">${k}</span>
            <div style="flex:1;height:7px;background:rgba(255,255,255,0.08);border-radius:999px;overflow:hidden;">
              <div style="width:${Math.round(100 * Math.abs(v) / maxS)}%;height:100%;background:${v >= 0 ? "#10b981" : "#ef4444"};"></div>
            </div>
            <span style="width:46px;text-align:right;font-family:var(--font-mono);color:${v >= 0 ? "#10b981" : "#ef4444"};">${v >= 0 ? "+" : ""}${v.toFixed(2)}</span>
          </div>
        `).join("");
        const nPass = gates.filter(x => !x.flagged).length;
        const rEl = document.getElementById("ch6-status-readout");
        rEl.textContent = `${cand.ml?.final_verdict} · ${nPass}/5 GATES PASS · Score ${cand.ml?.calibrated_score?.toFixed(0)}/100`;
        rEl.style.color = cand.ml?.final_verdict === "PLANET CANDIDATE" ? "#10b981" : (cand.ml?.final_verdict === "LIKELY FALSE POSITIVE" ? "#ef4444" : "#f59e0b");
        return;
      }
      const g = [
        { lbl: "[HARD] Odd/Even", cls: m === "oddeven" ? "hard" : "" },
        { lbl: "[HARD] Secondary Eclipse", cls: m === "secondary" ? "hard" : "" },
        { lbl: "[HARD] Duration", cls: "" },
        { lbl: "[SOFT] V-Shape", cls: m === "secondary" ? "soft" : "" },
        { lbl: "[SOFT] Alias", cls: "" },
      ];
      document.getElementById("ch6-gates").innerHTML = g.map(x => `<span class="gate-chip ${x.cls}">${x.lbl}</span>`).join("");
      const isPlanet = m === "clean" || m === "gap";
      const rows = isPlanet
        ? [["cnn_prob", m === "clean" ? "+1.84" : "+1.18", m === "clean" ? 92 : 66, "#10b981"], ["flat_bottom", "+1.12", 62, "#10b981"], ["secondary_sigma", "+0.68", 40, "#10b981"], ["odd_even_sigma", "+0.54", 32, "#10b981"]]
        : [["secondary_sigma", m === "secondary" ? "-2.40" : "+0.18", m === "secondary" ? 96 : 16, m === "secondary" ? "#ef4444" : "#10b981"],
           ["odd_even_sigma", m === "oddeven" ? "-2.25" : "+0.20", m === "oddeven" ? 92 : 14, m === "oddeven" ? "#ef4444" : "#10b981"],
           ["cnn_prob", "-1.62", 72, "#ef4444"], ["flat_bottom", "-0.94", 46, "#f59e0b"]];
      document.getElementById("ch6-shap-bars").innerHTML = rows.map(([k, v, w, col]) => `
        <div style="font-size:11px;display:flex;align-items:center;gap:8px;">
          <span style="width:118px;font-family:var(--font-mono);color:#cbd5e1;">${k}</span>
          <div style="flex:1;height:7px;background:rgba(255,255,255,0.08);border-radius:999px;overflow:hidden;">
            <div style="width:${w}%;height:100%;background:${col};"></div>
          </div>
          <span style="width:46px;text-align:right;font-family:var(--font-mono);color:${col};">${v}</span>
        </div>
      `).join("");
      const readout = m === "clean" ? "σ(T₀) = ±0.42 min · 5/5 GATES PASS"
        : (m === "gap" ? "σ(T₀) = ±2.18 min (Egress Gap!) · 5/5 PASS"
        : (m === "secondary" ? "FALSE POSITIVE · Phase 0.5 Eclipse (42σ)" : "FALSE POSITIVE · Odd/Even Mismatch (11σ)"));
      const rEl = document.getElementById("ch6-status-readout");
      rEl.textContent = readout;
      rEl.style.color = m === "clean" ? "#10b981" : (m === "gap" ? "#f59e0b" : "#ef4444");
    };
    document.querySelectorAll("[data-ch6-mode]").forEach(b => b.addEventListener("click", () => {
      ANAT.ch6.mode = b.dataset.ch6Mode;
      document.querySelectorAll("[data-ch6-mode]").forEach(x => x.classList.toggle("active", x === b));
      updateCh6Panels();
      ANAT_DIRTY.ch6 = true;
    }));
    document.getElementById("ch6-rerun").addEventListener("click", () => { ANAT.ch6.seed = Math.floor(Math.random() * 10000); ANAT_DIRTY.ch6 = true; });
    window._updateCh6Panels = updateCh6Panels;
    const syncBtn = document.getElementById("anat-sync-btn");
    if (syncBtn) syncBtn.addEventListener("click", syncAnatomyToStar);
    updateCh6Panels();

    // Ch7: O - C & TTVs
    const syncCh7 = () => {
      document.getElementById("ch7-dp").value = Math.round(ANAT.ch7.dpSec);
      document.getElementById("ch7-dp-val").textContent = ANAT.ch7.dpSec.toFixed(1) + " s";
      document.getElementById("ch7-ttv").value = Math.round(ANAT.ch7.ttvMin);
      document.getElementById("ch7-ttv-val").textContent = ANAT.ch7.ttvMin.toFixed(1) + " min";
      ANAT_DIRTY.ch7 = true;
    };
    document.querySelectorAll("[data-ch7-mode]").forEach(b => b.addEventListener("click", () => {
      const m = b.dataset.ch7Mode;
      ANAT.ch7.mode = m;
      if (!ANAT.ch7.cand) ANAT.ch7.starMode = false;
      document.querySelectorAll("[data-ch7-mode]").forEach(x => x.classList.toggle("active", x === b));
      if (m === "exact") { ANAT.ch7.dpSec = 0; ANAT.ch7.ttvMin = 0; }
      else if (m === "slope") { ANAT.ch7.dpSec = 9; ANAT.ch7.ttvMin = 0; }
      else { ANAT.ch7.dpSec = 0; ANAT.ch7.ttvMin = 12; }
      syncCh7();
    }));
    document.getElementById("ch7-dp").addEventListener("input", e => {
      if (!ANAT.ch7.cand) ANAT.ch7.starMode = false;
      ANAT.ch7.dpSec = Number(e.target.value); syncCh7();
    });
    document.getElementById("ch7-ttv").addEventListener("input", e => {
      if (!ANAT.ch7.cand) ANAT.ch7.starMode = false;
      ANAT.ch7.ttvMin = Number(e.target.value); syncCh7();
    });

    // Direct Bridge Buttons -> Analysis Workspace (synced to active star)
    document.getElementById("bridge-ch1").addEventListener("click", () => jumpToAnalysis("workbench", APP.starKey));
    document.getElementById("bridge-ch2").addEventListener("click", () => jumpToAnalysis("workbench", APP.starKey));
    document.getElementById("bridge-ch4").addEventListener("click", () => jumpToAnalysis("workbench", APP.starKey));
    document.getElementById("bridge-ch5").addEventListener("click", () => jumpToAnalysis("workbench", APP.starKey));
    document.getElementById("bridge-ch6").addEventListener("click", () => jumpToAnalysis("workbench", APP.starKey));
    document.getElementById("bridge-ch7").addEventListener("click", () => jumpToAnalysis("workbench", APP.starKey));
    document.getElementById("cta-open-wb").addEventListener("click", () => jumpToAnalysis("workbench"));
    document.getElementById("cta-open-triage").addEventListener("click", () => jumpToAnalysis("triage"));

    requestAnimationFrame(animateAnatomy);
  }

  function seededRand(seed) {
    let s = (seed % 2147483646) + 1;
    return () => { s = (s * 16807) % 2147483647; return (s - 1) / 2147483646; };
  }

  function circleOverlapFrac(d, rp) {
    if (d >= 1 + rp) return 0;
    if (d <= 1 - rp) return rp * rp;
    const x = Math.max(0, Math.min(1, (1 + rp - d) / (2 * rp)));
    return rp * rp * (x * x * (3 - 2 * x));
  }

  function animateAnatomy() {
    requestAnimationFrame(animateAnatomy);
    if (document.hidden || APP.view !== "anatomy") return;

    // --- CH1: TRANSIT GEOMETRY & PYTHAGOREAN CHORD ---
    if ((ANAT.ch1.playing && ANAT_VIS.ch1) || ANAT_DIRTY.ch1) {
      ANAT_DIRTY.ch1 = false;
      if (ANAT.ch1.playing) {
        ANAT.ch1.phase += 0.0016;
        if (ANAT.ch1.phase > 0.12) ANAT.ch1.phase = -0.12;
        document.getElementById("ch1-pos").value = Math.round(ANAT.ch1.phase * 1000);
        document.getElementById("ch1-pos-val").textContent = ANAT.ch1.phase.toFixed(2);
      }
    const c1 = document.getElementById("ch1-canvas"), ctx1 = c1.getContext("2d");
    const W1 = c1.width, H1 = c1.height, sx = W1 * 0.5, sy = 88, sr = 62;
    ctx1.clearRect(0, 0, W1, H1);
    const sg = ctx1.createRadialGradient(sx, sy, 4, sx, sy, sr);
    sg.addColorStop(0, ANAT.ch1.starCore || "#fffbeb");
    sg.addColorStop(0.65, ANAT.ch1.starColor || (ANAT.ch1.ld ? "#fbbf24" : "#fde68a"));
    sg.addColorStop(1, ANAT.ch1.ld ? (ANAT.ch1.starEdge || "#92400e") : (ANAT.ch1.starColor || "#fbbf24"));
    ctx1.fillStyle = sg; ctx1.beginPath(); ctx1.arc(sx, sy, sr, 0, Math.PI * 2); ctx1.fill();

    if (!ANAT.ch1.hasSignal || ANAT.ch1.rp <= 0) {
      document.getElementById("ch1-bright").textContent = "Flux: 100.00% (No Signal)";
      document.getElementById("ch1-kpi-depth").textContent = "0.00%";
      document.getElementById("ch1-kpi-t14").textContent = "0.00 h";
      document.getElementById("ch1-kpi-t23").textContent = "0.00 h";
      document.getElementById("ch1-kpi-geom").textContent = "No Transit Detected";
      ctx1.strokeStyle = "#64748b"; ctx1.lineWidth = 2; ctx1.beginPath();
      ctx1.moveTo(36, 210); ctx1.lineTo(W1 - 36, 210); ctx1.stroke();
      ctx1.fillStyle = "#94a3b8"; ctx1.font = "11px monospace";
      ctx1.fillText(`${ANAT.ch1.starKey}: 0 periodic transits detected above threshold`, 36, 236);
    } else {
      // Draw Pythagorean chord & b line
      const pyNorm = ANAT.ch1.b;
      const halfChord = Math.sqrt(Math.max(0, (1 + ANAT.ch1.rp) ** 2 - pyNorm * pyNorm));
      ctx1.strokeStyle = "rgba(56,189,248,0.45)"; ctx1.setLineDash([4, 3]); ctx1.lineWidth = 1.2;
      ctx1.beginPath(); ctx1.moveTo(sx - halfChord * sr, sy + pyNorm * sr); ctx1.lineTo(sx + halfChord * sr, sy + pyNorm * sr); ctx1.stroke();
      ctx1.strokeStyle = "rgba(255,255,255,0.35)";
      ctx1.beginPath(); ctx1.moveTo(sx, sy); ctx1.lineTo(sx, sy + pyNorm * sr); ctx1.stroke();
      ctx1.setLineDash([]);

      const spanHalf = 0.08 * (11.0 / Math.max(2.5, Math.min(30, ANAT.ch1.ars)));
      const pxNorm = ANAT.ch1.phase / Math.max(spanHalf, 0.015);
      const dCenter = Math.hypot(pxNorm, pyNorm);
      const prPx = Math.max(2.5, ANAT.ch1.rp * sr);
      ctx1.fillStyle = ANAT.ch1.isEB ? "#7f1d1d" : "#05070a";
      ctx1.beginPath(); ctx1.arc(sx + pxNorm * sr, sy + pyNorm * sr, prPx, 0, Math.PI * 2); ctx1.fill();
      ctx1.strokeStyle = ANAT.ch1.isEB ? "#ef4444" : "rgba(56,189,248,0.6)"; ctx1.lineWidth = 1.4; ctx1.stroke();

      const ldFactor = ANAT.ch1.ld ? (0.72 + 0.36 * Math.sqrt(Math.max(0, 1 - Math.min(1, dCenter * dCenter)))) : 1.0;
      const fluxNow = 1.0 - circleOverlapFrac(dCenter, ANAT.ch1.rp) * ldFactor;
      const fluxDec = ANAT.ch1.rp < 0.03 ? 3 : 2;
      document.getElementById("ch1-bright").textContent = `Flux: ${(fluxNow * 100).toFixed(fluxDec)}%`;

      const P_d = ANAT.ch1.periodDays || 4.0;
      const arg14 = Math.min(0.999, Math.sqrt(Math.max(0, (1 + ANAT.ch1.rp) ** 2 - pyNorm * pyNorm)) / Math.max(1.1, ANAT.ch1.ars));
      const arg23 = Math.min(0.999, Math.sqrt(Math.max(0, (1 - ANAT.ch1.rp) ** 2 - pyNorm * pyNorm)) / Math.max(1.1, ANAT.ch1.ars));
      const t14_h = (P_d / Math.PI) * Math.asin(arg14) * 24;
      const isGrazing = pyNorm > (1 - ANAT.ch1.rp);
      const t23_h = isGrazing ? 0 : (P_d / Math.PI) * Math.asin(arg23) * 24;
      const depthPct = (ANAT.ch1.rp ** 2) * 100;
      document.getElementById("ch1-kpi-depth").textContent = depthPct < 0.1 ? `${depthPct.toFixed(3)}%` : `${depthPct.toFixed(2)}%`;
      document.getElementById("ch1-kpi-t14").textContent = `${t14_h.toFixed(2)} h`;
      document.getElementById("ch1-kpi-t23").textContent = isGrazing ? "0.00 h" : `${t23_h.toFixed(2)} h`;
      document.getElementById("ch1-kpi-geom").textContent = ANAT.ch1.isEB ? "Grazing Binary" : (isGrazing ? "V-Shaped (Grazing)" : "U-Shaped");

      const maxDrop = Math.max(0.00018, ANAT.ch1.rp * ANAT.ch1.rp * 1.45);
      ctx1.strokeStyle = ANAT.ch1.isEB ? "#ef4444" : "#38bdf8"; ctx1.lineWidth = 2.2; ctx1.beginPath();
      for (let i = 0; i <= 160; i++) {
        const ph = -0.12 + (i / 160) * 0.24, dc = Math.hypot(ph / Math.max(spanHalf, 0.015), pyNorm);
        const ldf = ANAT.ch1.ld ? (0.72 + 0.36 * Math.sqrt(Math.max(0, 1 - Math.min(1, dc * dc)))) : 1.0;
        const fl = 1.0 - circleOverlapFrac(dc, ANAT.ch1.rp) * ldf;
        const gx = 36 + (i / 160) * (W1 - 72), gy = 186 + ((1 - fl) / maxDrop) * 98;
        if (i === 0) ctx1.moveTo(gx, gy); else ctx1.lineTo(gx, gy);
      }
      ctx1.stroke();
      const curGx = 36 + ((ANAT.ch1.phase + 0.12) / 0.24) * (W1 - 72), curGy = 186 + ((1 - fluxNow) / maxDrop) * 98;
      ctx1.fillStyle = "#fff"; ctx1.beginPath(); ctx1.arc(curGx, curGy, 4.5, 0, Math.PI * 2); ctx1.fill();
    }
    }

    // --- CH2: LIMB DARKENING I(mu) & FILTER COMPARISON ---
    if (ANAT_DIRTY.ch2) {
      ANAT_DIRTY.ch2 = false;
      const c2 = document.getElementById("ch2-canvas"), ctx2 = c2.getContext("2d"), W2 = c2.width, H2 = c2.height;
    ctx2.clearRect(0, 0, W2, H2);
    const { u1, u2, b: b2, rp: rp2 } = ANAT.ch2;
    // Left: I(mu) vs r/R*
    const lx0 = 40, lw = 225, lyTop = 36, lh = 220;
    ctx2.strokeStyle = "rgba(255,255,255,0.16)";
    ctx2.beginPath(); ctx2.moveTo(lx0, lyTop); ctx2.lineTo(lx0, lyTop + lh); ctx2.lineTo(lx0 + lw, lyTop + lh); ctx2.stroke();
    ctx2.strokeStyle = ANAT.ch2.starColor || "#fbbf24"; ctx2.lineWidth = 2.4; ctx2.beginPath();
    for (let i = 0; i <= 100; i++) {
      const r = i / 100;
      const mu = Math.sqrt(Math.max(0, 1 - r * r));
      const I = Math.max(0.05, 1 - u1 * (1 - mu) - u2 * (1 - mu) * (1 - mu));
      const px = lx0 + r * lw, py = lyTop + lh - I * (lh - 16);
      if (i === 0) ctx2.moveTo(px, py); else ctx2.lineTo(px, py);
    }
    ctx2.stroke();
    ctx2.fillStyle = "#94a3b8"; ctx2.font = "10.5px monospace";
    ctx2.fillText("Disc Centre (μ=1) → Limb (μ=0)", lx0, lyTop + lh + 18);
    ctx2.fillText(`I(μ) · ${ANAT.ch2.starKey}`, lx0 + 6, lyTop + 12);

    // Right: Uniform vs Limb-Darkened Light Curve
    const rx0 = 305, rw = 290, ryTop = 48;
    if (rp2 <= 0) {
      document.getElementById("ch2-depth-readout").textContent = `${ANAT.ch2.starKey}: No Transit Detected (0.00% k²)`;
      ctx2.strokeStyle = "rgba(255,255,255,0.35)"; ctx2.setLineDash([5, 4]); ctx2.lineWidth = 1.6;
      ctx2.beginPath(); ctx2.moveTo(rx0, ryTop + 20); ctx2.lineTo(rx0 + rw, ryTop + 20); ctx2.stroke(); ctx2.setLineDash([]);
      ctx2.strokeStyle = "#38bdf8"; ctx2.lineWidth = 2.2;
      ctx2.beginPath(); ctx2.moveTo(rx0, ryTop + 20); ctx2.lineTo(rx0 + rw, ryTop + 20); ctx2.stroke();
      ctx2.fillStyle = "#94a3b8"; ctx2.fillText(`${ANAT.ch2.starKey}: Flat baseline (0 signals)`, rx0, ryTop + 225);
    } else {
      const muCenter = Math.sqrt(Math.max(0, 1 - b2 * b2));
      const iNorm = 1 - u1 / 3 - u2 / 6;
      const iAtB = Math.max(0.08, 1 - u1 * (1 - muCenter) - u2 * (1 - muCenter) * (1 - muCenter));
      const midDepthLD = (rp2 * rp2) * (iAtB / Math.max(iNorm, 0.2));
      const dec2 = rp2 < 0.03 ? 3 : 2;
      document.getElementById("ch2-depth-readout").textContent =
        `${ANAT.ch2.starKey} Depth: ${(midDepthLD * 100).toFixed(dec2)}% (vs ${(rp2 * rp2 * 100).toFixed(dec2)}% k²)`;

      const yScale2 = Math.max(0.0002, midDepthLD * 1.45, rp2 * rp2 * 1.45);
      // Dashed uniform curve
      ctx2.strokeStyle = "rgba(255,255,255,0.35)"; ctx2.setLineDash([5, 4]); ctx2.lineWidth = 1.6; ctx2.beginPath();
      for (let i = 0; i <= 140; i++) {
        const ph = -0.10 + (i / 140) * 0.20, dc = Math.hypot(ph / 0.06, b2);
        const fl = 1.0 - circleOverlapFrac(dc, rp2);
        const px = rx0 + (i / 140) * rw, py = ryTop + ((1 - fl) / yScale2) * 190;
        if (i === 0) ctx2.moveTo(px, py); else ctx2.lineTo(px, py);
      }
      ctx2.stroke(); ctx2.setLineDash([]);

      // Solid limb-darkened curve
      ctx2.strokeStyle = "#38bdf8"; ctx2.lineWidth = 2.5; ctx2.beginPath();
      for (let i = 0; i <= 140; i++) {
        const ph = -0.10 + (i / 140) * 0.20, dc = Math.hypot(ph / 0.06, b2);
        const mu = Math.sqrt(Math.max(0, 1 - Math.min(1, dc * dc)));
        const weight = Math.max(0.08, (1 - u1 * (1 - mu) - u2 * (1 - mu) * (1 - mu)) / Math.max(iNorm, 0.2));
        const fl = 1.0 - circleOverlapFrac(dc, rp2) * weight;
        const px = rx0 + (i / 140) * rw, py = ryTop + ((1 - fl) / yScale2) * 190;
        if (i === 0) ctx2.moveTo(px, py); else ctx2.lineTo(px, py);
      }
      ctx2.stroke();
      ctx2.fillStyle = "#94a3b8"; ctx2.fillText("Dashed: Uniform | Cyan: Limb-Darkened", rx0, ryTop + 225);
    }
    }

    // --- CH3: APERTURE PHOTOMETRY & SEEING ---
    if (ANAT_DIRTY.ch3) {
      ANAT_DIRTY.ch3 = false;
      const c3 = document.getElementById("ch3-canvas"), ctx3 = c3.getContext("2d"), W3 = c3.width, H3 = c3.height;
    ctx3.clearRect(0, 0, W3, H3);
    const sigmaSee = ANAT.ch3.fwhm / 2.355;
    const rap = ANAT.ch3.rap;
    const eta = 1 - Math.exp(-(rap * rap) / (2 * sigmaSee * sigmaSee));
    const skyPx = ANAT.ch3.sky * 1.4;
    const fStar = ANAT.ch3.fStar || 25000;
    const snrForR = (r) => {
      const e = 1 - Math.exp(-(r * r) / (2 * sigmaSee * sigmaSee));
      return (fStar * e) / Math.sqrt(Math.max(1, fStar * e + Math.PI * r * r * skyPx));
    };
    const snrNow = snrForR(rap);
    document.getElementById("ch3-snr-readout").textContent = `Enclosed η: ${(eta * 100).toFixed(1)}% · SNR: ${snrNow.toFixed(0)} (${ANAT.ch3.starKey} · ${ANAT.ch3.mission})`;

    // Left: 2D PSF stamp + aperture + sky annulus
    const sx3 = 135, sy3 = H3 * 0.5, pxScale = 16;
    const psfR = Math.max(12, sigmaSee * pxScale * 3.5);
    const pg = ctx3.createRadialGradient(sx3, sy3, 1, sx3, sy3, psfR);
    pg.addColorStop(0, "rgba(255,252,235,0.98)");
    pg.addColorStop(0.35, "rgba(253,224,71,0.55)");
    pg.addColorStop(0.7, "rgba(56,189,248,0.18)");
    pg.addColorStop(1, "rgba(5,7,10,0)");
    ctx3.fillStyle = pg; ctx3.beginPath(); ctx3.arc(sx3, sy3, psfR, 0, Math.PI * 2); ctx3.fill();

    // Aperture circle + sky annulus
    ctx3.strokeStyle = "#10b981"; ctx3.lineWidth = 2; ctx3.beginPath(); ctx3.arc(sx3, sy3, rap * pxScale, 0, Math.PI * 2); ctx3.stroke();
    ctx3.strokeStyle = "rgba(148,163,184,0.55)"; ctx3.setLineDash([4, 3]); ctx3.lineWidth = 1.4;
    ctx3.beginPath(); ctx3.arc(sx3, sy3, Math.min(115, (rap + 1.4) * pxScale), 0, Math.PI * 2); ctx3.stroke();
    ctx3.beginPath(); ctx3.arc(sx3, sy3, Math.min(126, (rap + 2.4) * pxScale), 0, Math.PI * 2); ctx3.stroke();
    ctx3.setLineDash([]);
    ctx3.fillStyle = "#94a3b8"; ctx3.font = "10.5px monospace";
    ctx3.fillText("Green: Target Aperture | Dashed: Sky Annulus", 20, H3 - 14);

    // Right: SNR(r) curve
    const gx3 = 300, gw3 = 295, gy3 = 38, gh3 = 215;
    ctx3.strokeStyle = "rgba(255,255,255,0.16)";
    ctx3.beginPath(); ctx3.moveTo(gx3, gy3); ctx3.lineTo(gx3, gy3 + gh3); ctx3.lineTo(gx3 + gw3, gy3 + gh3); ctx3.stroke();
    let maxSnr = 1;
    for (let i = 1; i <= 65; i++) maxSnr = Math.max(maxSnr, snrForR(i / 10));
    ctx3.strokeStyle = "#38bdf8"; ctx3.lineWidth = 2.4; ctx3.beginPath();
    for (let i = 0; i <= 55; i++) {
      const r = 1.0 + (i / 55) * 5.5;
      const x = gx3 + ((r - 1.0) / 5.5) * gw3;
      const y = gy3 + gh3 - (snrForR(r) / (maxSnr * 1.08)) * (gh3 - 14);
      if (i === 0) ctx3.moveTo(x, y); else ctx3.lineTo(x, y);
    }
    ctx3.stroke();
    const curX3 = gx3 + ((Math.min(6.5, Math.max(1.0, rap)) - 1.0) / 5.5) * gw3;
    const curY3 = gy3 + gh3 - (snrNow / (maxSnr * 1.08)) * (gh3 - 14);
    ctx3.fillStyle = "#10b981"; ctx3.beginPath(); ctx3.arc(curX3, curY3, 5, 0, Math.PI * 2); ctx3.fill();
    ctx3.fillStyle = "#94a3b8"; ctx3.fillText(`SNR vs. r_ap (${ANAT.ch3.mission})`, gx3, gy3 + gh3 + 20);
    }

    // --- CH4: DIFFERENTIAL PHOTOMETRY & BIWEIGHT DETRENDING ---
    if (ANAT_DIRTY.ch4) {
      ANAT_DIRTY.ch4 = false;
      const c4 = document.getElementById("ch4-canvas"), ctx4 = c4.getContext("2d"), W4 = c4.width, H4 = c4.height;
    ctx4.clearRect(0, 0, W4, H4);
    const rng4 = seededRand(ANAT.ch4.seed);
    const m4 = ANAT.ch4.mode, nComp = ANAT.ch4.ncomp, drift = ANAT.ch4.drift;
    if (m4 === "live_star" && APP.starResp?.star_data) {
      const sd4 = APP.starResp.star_data;
      const rawF = sd4.raw_series?.flux || [], trF = sd4.raw_series?.trend || [], clnF = sd4.clean_series?.flux || [];
      const drawReal4 = (arr, yBase, scale, col) => {
        if (!arr.length) return;
        const step = Math.max(1, Math.floor(arr.length / 240));
        const pts = [];
        for (let i = 0; i < arr.length; i += step) pts.push(arr[i]);
        const mn = Math.min(...pts), mx = Math.max(...pts), sp = Math.max(mx - mn, 1e-5);
        ctx4.strokeStyle = col; ctx4.lineWidth = 1.8; ctx4.beginPath();
        pts.forEach((v, i) => {
          const x = 24 + (i / Math.max(pts.length - 1, 1)) * (W4 - 48);
          const y = yBase + (0.5 - (v - mn) / sp) * scale;
          if (i === 0) ctx4.moveTo(x, y); else ctx4.lineTo(x, y);
        });
        ctx4.stroke();
      };
      drawReal4(trF, 82, 70, "rgba(148,163,184,0.65)");
      drawReal4(rawF, 82, 70, "#38bdf8");
      drawReal4(clnF, 215, 76, "#10b981");
      ctx4.fillStyle = "#94a3b8"; ctx4.font = "10.5px monospace";
      ctx4.fillText("Top: Real NASA Raw Flux (Cyan) & Biweight Trend | Bottom: Cleaned Flux (Green)", 24, H4 - 12);
      const dc4 = sd4.depth_comparison || {};
      const r4 = document.getElementById("ch4-readout");
      r4.textContent = dc4.kyber_depth_ppm > 0
        ? `Real ${APP.starKey}: KYBER ${dc4.kyber_depth_ppm.toFixed(1)} ppm vs Naive ${dc4.naive_depth_ppm.toFixed(1)} ppm`
        : `Real ${APP.starKey}: Flat detrended baseline (0 signals)`;
      r4.style.color = "#10b981";
    } else {
    const N4 = 150;
    const targetRaw = [], compSum = [], corrected = [];
    for (let i = 0; i < N4; i++) {
      const u = i / (N4 - 1);
      const transit = Math.abs(u - 0.5) < 0.065 ? -0.025 : 0;
      const airmass = (m4 === "clouds" || m4 === "varcomp") ? -0.045 * drift * u * u : 0;
      const cloud = (m4 === "clouds" || m4 === "varcomp") ? -0.06 * drift * Math.exp(-((u - 0.34) ** 2) / 0.0028) : 0;
      const spot = (m4 === "kyber" || m4 === "naive") ? 0.032 * drift * Math.sin(u * 10.5) : 0;
      const noiseT = (rng4() - 0.5) * 0.006;
      const tVal = 1.0 + airmass + cloud + spot + transit + noiseT;
      targetRaw.push(tVal);

      let cAcc = 0;
      for (let cIdx = 0; cIdx < nComp; cIdx++) {
        const varSig = (m4 === "varcomp" && cIdx === 0) ? 0.045 * Math.sin(u * 9.0) : 0;
        cAcc += 1.0 + airmass + cloud + varSig + (rng4() - 0.5) * 0.006;
      }
      const cMean = cAcc / nComp;
      compSum.push(cMean);
      if (m4 === "clouds" || m4 === "varcomp") corrected.push(tVal / cMean);
      else if (m4 === "kyber") corrected.push(1.0 + transit + noiseT);
      else corrected.push(1.0 + (Math.abs(u - 0.5) < 0.065 ? transit * 0.52 : 0) + noiseT);
    }
    const drawLine4 = (arr, yBase, scale, col) => {
      ctx4.strokeStyle = col; ctx4.lineWidth = 2; ctx4.beginPath();
      arr.forEach((v, i) => {
        const x = 24 + (i / (arr.length - 1)) * (W4 - 48), y = yBase + (1.0 - v) * scale;
        if (i === 0) ctx4.moveTo(x, y); else ctx4.lineTo(x, y);
      });
      ctx4.stroke();
    };
    drawLine4(compSum, 72, 720, "rgba(148,163,184,0.65)");
    drawLine4(targetRaw, 88, 720, "#38bdf8");
    drawLine4(corrected, 215, 1100, m4 === "varcomp" || m4 === "naive" ? "#f59e0b" : "#10b981");
    ctx4.fillStyle = "#94a3b8"; ctx4.font = "10.5px monospace";
    ctx4.fillText("Top: Target (Cyan) & Comparison Ensemble (Gray) | Bottom: Corrected Curve", 24, H4 - 12);
    const r4 = document.getElementById("ch4-readout");
    if (m4 === "clouds") { r4.textContent = "Clouds Divided Out · True Dip Recovered"; r4.style.color = "#10b981"; }
    else if (m4 === "varcomp") { r4.textContent = "Variable Comp Star Contaminates Ratio!"; r4.style.color = "#ef4444"; }
    else if (m4 === "kyber") { r4.textContent = "KYBER Masked Biweight: 98% Depth Kept"; r4.style.color = "#10b981"; }
    else { r4.textContent = "Naive Rolling Median Crushes Dip Core!"; r4.style.color = "#f59e0b"; }
    }
    }

    // --- CH5: WHITE NOISE VS RED NOISE (LOG-LOG ALLAN DEVIATION) ---
    if (ANAT_DIRTY.ch5) {
      ANAT_DIRTY.ch5 = false;
      const c5 = document.getElementById("ch5-canvas"), ctx5 = c5.getContext("2d"), W5 = c5.width, H5 = c5.height;
    ctx5.clearRect(0, 0, W5, H5);
    const bins = [1, 2, 4, 8, 16, 32, 64];
    const useStar5 = ANAT.ch5.starMode && Array.isArray(ANAT.ch5.empRms) && ANAT.ch5.empRms.length === 7;
    const sw = ANAT.ch5.sw, sr5 = ANAT.ch5.sr;
    const sig1 = useStar5 ? ANAT.ch5.empRms[0] : Math.hypot(sw, sr5);
    const obsVals5 = useStar5 ? ANAT.ch5.empRms : bins.map(n => Math.sqrt((sw * sw) / n + sr5 * sr5));
    const idealVals5 = bins.map(n => sig1 / Math.sqrt(n));
    const betaDur = useStar5 ? ANAT.ch5.starBeta : Math.max(1.0, obsVals5[4] / Math.max(1, idealVals5[4]));
    const bEl = document.getElementById("ch5-beta-readout");
    bEl.textContent = useStar5 ? `Pont β (${ANAT.ch5.starKey}): ${betaDur.toFixed(2)}×` : `Pont β (N=16): ${betaDur.toFixed(2)}×`;
    bEl.style.color = betaDur < 1.3 ? "#10b981" : (betaDur < 2.2 ? "#f59e0b" : "#ef4444");

    const allVals5 = [...obsVals5, ...idealVals5].filter(v => v > 0);
    const minL5 = Math.log10(Math.max(3, Math.min(...allVals5) * 0.75));
    const maxL5 = Math.log10(Math.max(100, Math.max(...allVals5) * 1.25));
    const spanL5 = Math.max(0.8, maxL5 - minL5);

    const gx5 = 54, gw5 = W5 - 90, gy5 = 28, gh5 = 225;
    ctx5.strokeStyle = "rgba(255,255,255,0.16)";
    ctx5.beginPath(); ctx5.moveTo(gx5, gy5); ctx5.lineTo(gx5, gy5 + gh5); ctx5.lineTo(gx5 + gw5, gy5 + gh5); ctx5.stroke();
    const toX5 = (n) => gx5 + (Math.log2(n) / 6) * gw5;
    const toY5 = (val) => gy5 + gh5 - ((Math.log10(Math.max(val, 3)) - minL5) / spanL5) * (gh5 - 12);

    // Ideal 1/sqrt(N) line
    ctx5.strokeStyle = "rgba(255,255,255,0.45)"; ctx5.setLineDash([5, 4]); ctx5.lineWidth = 1.8; ctx5.beginPath();
    bins.forEach((n, i) => {
      const x = toX5(n), y = toY5(idealVals5[i]);
      if (i === 0) ctx5.moveTo(x, y); else ctx5.lineTo(x, y);
    });
    ctx5.stroke(); ctx5.setLineDash([]);

    // Observed white + red curve
    ctx5.strokeStyle = "#f59e0b"; ctx5.lineWidth = 2.6; ctx5.beginPath();
    bins.forEach((n, i) => {
      const x = toX5(n), y = toY5(obsVals5[i]);
      if (i === 0) ctx5.moveTo(x, y); else ctx5.lineTo(x, y);
    });
    ctx5.stroke();
    ctx5.fillStyle = "#94a3b8"; ctx5.font = "10.5px monospace";
    ctx5.fillText(
      useStar5 ? `Dashed: Ideal 1/√N | Amber: ${ANAT.ch5.starKey} Measured Binned RMS` : "Dashed: Ideal 1/√N White Noise | Amber: Actual Binned RMS (White + Red)",
      gx5, gy5 + gh5 + 22
    );
    }

    // --- CH6: MCMC FIT, EGRESS GAP & VETTING ---
    const ch6Animated = ANAT.ch6.mode !== "live_star" && ANAT.ch6.mode !== "clean" && ANAT.ch6.mode !== "gap";
    if ((ch6Animated && ANAT_VIS.ch6) || ANAT_DIRTY.ch6) {
      ANAT_DIRTY.ch6 = false;
      if (ch6Animated) ANAT.ch6.t += 0.02;
      const c6 = document.getElementById("ch6-canvas"), ctx6 = c6.getContext("2d"), W6 = c6.width, H6 = c6.height;
    ctx6.clearRect(0, 0, W6, H6);
    const m6 = ANAT.ch6.mode, rng6 = seededRand(ANAT.ch6.seed);
    if (m6 === "live_star") {
      const liveCand6 = (APP.starResp?.star_data?.candidates || [])[APP.selectedCandIdx];
      if (!liveCand6 || !(liveCand6.folded?.model_flux || []).length) {
        const fl6 = APP.starResp?.star_data?.clean_series?.flux || [];
        const step6 = Math.max(1, Math.floor(fl6.length / 180));
        ctx6.strokeStyle = "rgba(255,255,255,0.22)"; ctx6.setLineDash([4, 4]);
        ctx6.beginPath(); ctx6.moveTo(28, H6 * 0.5); ctx6.lineTo(W6 - 28, H6 * 0.5); ctx6.stroke(); ctx6.setLineDash([]);
        ctx6.fillStyle = "rgba(148,163,184,0.75)";
        let idx6 = 0;
        const totalPts = Math.ceil(fl6.length / step6);
        for (let i = 0; i < fl6.length; i += step6) {
          const v = fl6[i];
          const x = 28 + (idx6 / Math.max(1, totalPts - 1)) * (W6 - 56);
          const y = Math.max(24, Math.min(H6 - 30, H6 * 0.5 + (1.0 - v) * 18000));
          ctx6.beginPath(); ctx6.arc(x, y, 2.2, 0, Math.PI * 2); ctx6.fill();
          idx6++;
        }
        ctx6.fillStyle = "#94a3b8"; ctx6.font = "11px monospace";
        ctx6.fillText(`${APP.starKey}: Cleaned Flux Baseline (0 periodic signals above SDE 7.5)`, 28, H6 - 14);
      } else {
        const f6 = liveCand6.folded;
        const hasSec6 = (liveCand6.vetting?.hard_flags || []).some(s => s.toLowerCase().includes("secondary"));
        const hw6 = hasSec6 ? 0.5 : Math.min(0.42, Math.max(0.03, 2.5 * (liveCand6.duration_days / Math.max(liveCand6.period, 1e-4))));
        const ph6 = f6.phase || [], fl6 = f6.flux || [], mph6 = f6.model_phase || [], mfl6 = f6.model_flux || [];
        const pts6 = [], mpts6 = [];
        ph6.forEach((v, i) => { if (Math.abs(v) <= hw6) pts6.push([v, fl6[i]]); });
        mph6.forEach((v, i) => { if (Math.abs(v) <= hw6) mpts6.push([v, mfl6[i]]); });
        const ys6 = [...pts6.map(x => x[1]), ...mpts6.map(x => x[1])];
        const mn6 = Math.min(...ys6), mx6 = Math.max(...ys6), sp6 = Math.max(mx6 - mn6, 1e-5);
        const toX6 = x => 28 + ((x + hw6) / (2 * hw6)) * (W6 - 56);
        const toY6 = y => 44 + (1 - (y - mn6) / sp6) * (H6 - 92);
        const isFP6 = liveCand6.ml?.final_verdict === "LIKELY FALSE POSITIVE";
        const relErr6 = Math.min(0.25, Math.max(0.03, (liveCand6.depth_ppm_err || 10) / Math.max(10, liveCand6.depth_ppm || 100)));
        if (mpts6.length > 2) {
          for (let d = 0; d < 10; d++) {
            const dScale = 1 + (rng6() - 0.5) * 2 * relErr6;
            ctx6.strokeStyle = isFP6 ? "rgba(239,68,68,0.22)" : "rgba(56,189,248,0.20)";
            ctx6.lineWidth = 1.2; ctx6.beginPath();
            mpts6.forEach(([x, y], i) => {
              const jY = 1.0 - (1.0 - y) * dScale;
              if (i === 0) ctx6.moveTo(toX6(x), toY6(jY)); else ctx6.lineTo(toX6(x), toY6(jY));
            });
            ctx6.stroke();
          }
        }
        ctx6.fillStyle = "rgba(148,163,184,0.65)";
        pts6.forEach(([x, y]) => { ctx6.beginPath(); ctx6.arc(toX6(x), toY6(y), 2.3, 0, Math.PI * 2); ctx6.fill(); });
        if (mpts6.length > 2) {
          ctx6.strokeStyle = liveCand6.ml?.final_verdict === "PLANET CANDIDATE" ? "#10b981" : (isFP6 ? "#ef4444" : "#f59e0b");
          ctx6.lineWidth = 2.6; ctx6.beginPath();
          mpts6.forEach(([x, y], i) => { if (i === 0) ctx6.moveTo(toX6(x), toY6(y)); else ctx6.lineTo(toX6(x), toY6(y)); });
          ctx6.stroke();
        }
        ctx6.fillStyle = isFP6 ? "#fca5a5" : "#94a3b8"; ctx6.font = "10.5px monospace";
        ctx6.fillText(`Real Folded Photometry & batman Posterior · ${APP.starKey} (P=${liveCand6.period.toFixed(4)} d)`, 28, H6 - 14);
      }
    } else if (m6 === "clean" || m6 === "gap") {
      // Draw MCMC sample family + data points (with gap at egress when m6 === "gap")
      const nDraw = m6 === "gap" ? 18 : 10;
      for (let d = 0; d < nDraw; d++) {
        const shift = (rng6() - 0.5) * (m6 === "gap" ? 0.065 : 0.012);
        ctx6.strokeStyle = m6 === "gap" ? "rgba(245,158,11,0.22)" : "rgba(56,189,248,0.20)";
        ctx6.lineWidth = 1.4; ctx6.beginPath();
        for (let i = 0; i <= 120; i++) {
          const u = i / 120, x = 28 + u * (W6 - 56);
          const dc = Math.abs(u - (0.5 + shift)) / 0.14;
          const dip = dc < 1 ? 125 * (1 - 0.25 * dc * dc) : 0;
          const y = 78 + dip;
          if (i === 0) ctx6.moveTo(x, y); else ctx6.lineTo(x, y);
        }
        ctx6.stroke();
      }
      ctx6.fillStyle = "#f8fafc";
      for (let i = 0; i < 65; i++) {
        const u = i / 64;
        if (m6 === "gap" && u > 0.54 && u < 0.72) continue;
        const dc = Math.abs(u - 0.5) / 0.14;
        const dip = dc < 1 ? 125 * (1 - 0.25 * dc * dc) : 0;
        ctx6.beginPath(); ctx6.arc(28 + u * (W6 - 56), 78 + dip + (rng6() - 0.5) * 14, 2.8, 0, Math.PI * 2); ctx6.fill();
      }
      if (m6 === "gap") {
        ctx6.fillStyle = "rgba(239,68,68,0.12)"; ctx6.fillRect(28 + 0.54 * (W6 - 56), 34, 0.18 * (W6 - 56), H6 - 70);
        ctx6.fillStyle = "#fca5a5"; ctx6.font = "11px monospace";
        ctx6.fillText("CLOUDS DROP OUT EGRESS", 28 + 0.54 * (W6 - 56) + 6, 52);
      }
    } else {
      // Binary orbit + folded secondary/odd-even light curve
      const ox = 120, oy = H6 * 0.5, orad = 70;
      ctx6.strokeStyle = "rgba(255,255,255,0.16)"; ctx6.beginPath(); ctx6.arc(ox, oy, orad, 0, Math.PI * 2); ctx6.stroke();
      ctx6.fillStyle = "#fde68a"; ctx6.beginPath(); ctx6.arc(ox, oy, 22, 0, Math.PI * 2); ctx6.fill();
      const bx = ox + orad * Math.cos(ANAT.ch6.t), by = oy + orad * Math.sin(ANAT.ch6.t);
      ctx6.fillStyle = m6 === "secondary" ? "#fb923c" : "#ef4444";
      ctx6.beginPath(); ctx6.arc(bx, by, 10, 0, Math.PI * 2); ctx6.fill();

      ctx6.strokeStyle = "#ef4444"; ctx6.lineWidth = 2.4; ctx6.beginPath();
      for (let i = 0; i <= 140; i++) {
        const u = i / 140, x = 235 + u * (W6 - 260);
        let d = 0;
        if (Math.abs(u - 0.25) < 0.055) d = 82;
        if (Math.abs(u - 0.75) < 0.055) d = m6 === "secondary" ? 42 : 48;
        const y = 105 + d;
        if (i === 0) ctx6.moveTo(x, y); else ctx6.lineTo(x, y);
      }
      ctx6.stroke();
      ctx6.fillStyle = "#fca5a5"; ctx6.font = "10.5px monospace";
      ctx6.fillText(m6 === "secondary" ? "Primary (0.0) + Secondary Eclipse (0.5)" : "Odd Cycle (Deep) vs Even Cycle (Shallow)", 235, H6 - 18);
      }
    }

    // --- CH7: O - C AND TTVs ---
    if (ANAT_DIRTY.ch7) {
      ANAT_DIRTY.ch7 = false;
      const c7 = document.getElementById("ch7-canvas"), ctx7 = c7.getContext("2d"), W7 = c7.width, H7 = c7.height;
    ctx7.clearRect(0, 0, W7, H7);
    const gx7 = 48, gw7 = W7 - 76, midY7 = H7 * 0.5, scaleY7 = 4.6;
    if (ANAT.ch7.starMode && !ANAT.ch7.cand) {
      ctx7.strokeStyle = "rgba(255,255,255,0.28)"; ctx7.setLineDash([4, 4]);
      ctx7.beginPath(); ctx7.moveTo(gx7, midY7); ctx7.lineTo(gx7 + gw7, midY7); ctx7.stroke(); ctx7.setLineDash([]);
      document.getElementById("ch7-oc-readout").textContent = `No Ephemeris · 0 Transits (${ANAT.ch7.starKey})`;
      ctx7.fillStyle = "#94a3b8"; ctx7.font = "11px monospace";
      ctx7.fillText(`${ANAT.ch7.starKey}: 0 Periodic Transits Detected (${ANAT.ch7.baseline.toFixed(1)} d baseline)`, gx7, midY7 - 16);
    } else {
      const nEpochs = ANAT.ch7.starMode ? Math.max(4, Math.min(60, ANAT.ch7.nEpochs || 40)) : 40;
      const sigT0 = ANAT.ch7.starMode ? ANAT.ch7.sigmaT0Min : 0.6;
      const sigP = ANAT.ch7.starMode ? ANAT.ch7.sigmaPMin : 0.14;
      // Prediction cone +- sqrt(sigma_T0^2 + (E * sigma_P)^2) minutes
      ctx7.fillStyle = "rgba(56,189,248,0.14)"; ctx7.beginPath();
      for (let e = 0; e <= nEpochs; e++) {
        const x = gx7 + (e / nEpochs) * gw7, sig = Math.hypot(sigT0, sigP * e);
        if (e === 0) ctx7.moveTo(x, midY7 - sig * scaleY7); else ctx7.lineTo(x, midY7 - sig * scaleY7);
      }
      for (let e = nEpochs; e >= 0; e--) {
        const x = gx7 + (e / nEpochs) * gw7, sig = Math.hypot(sigT0, sigP * e);
        ctx7.lineTo(x, midY7 + sig * scaleY7);
      }
      ctx7.closePath(); ctx7.fill();

      ctx7.strokeStyle = "rgba(255,255,255,0.28)"; ctx7.setLineDash([4, 4]);
      ctx7.beginPath(); ctx7.moveTo(gx7, midY7); ctx7.lineTo(gx7 + gw7, midY7); ctx7.stroke(); ctx7.setLineDash([]);

      const rng7 = seededRand(hashKeySeed(ANAT.ch7.starKey || "Kepler-10"));
      const step7 = nEpochs <= 16 ? 1 : 2;
      let sqSum = 0, cnt7 = 0;
      ctx7.fillStyle = "#38bdf8";
      for (let e = 0; e <= nEpochs; e += step7) {
        const oc = (e * ANAT.ch7.dpSec) / 60.0 + ANAT.ch7.ttvMin * Math.sin((e / nEpochs) * Math.PI * 2.5) + (rng7() - 0.5) * Math.max(0.6, sigT0 * 1.4);
        sqSum += oc * oc; cnt7++;
        const x = gx7 + (e / nEpochs) * gw7, y = midY7 - oc * scaleY7;
        ctx7.beginPath(); ctx7.arc(x, Math.max(20, Math.min(H7 - 24, y)), 4, 0, Math.PI * 2); ctx7.fill();
      }
      const rms7 = Math.sqrt(sqSum / Math.max(1, cnt7));
      const modeTxt7 = ANAT.ch7.ttvMin > 1 ? "TTV Perturbation" : (Math.abs(ANAT.ch7.dpSec) > 1 ? "Period Slope Error" : "Linear Ephemeris");
      const perTxt7 = ANAT.ch7.cand ? ` · P=${ANAT.ch7.cand.period.toFixed(3)} d` : "";
      document.getElementById("ch7-oc-readout").textContent =
        `RMS(O−C): ${rms7.toFixed(1)} min · ${ANAT.ch7.starKey}${perTxt7} (${modeTxt7})`;
      ctx7.fillStyle = "#94a3b8"; ctx7.font = "10.5px monospace";
      ctx7.fillText(`Epoch E = 0 -> ${nEpochs} (${ANAT.ch7.starKey}) | Cyan Cone = ±1σ Ephemeris Uncertainty`, gx7, H7 - 12);
    }
    }
  }

  // ==================== ANALYSIS WORKSPACE (PLOTLY) ====================
  function renderWorkbench() {
    if (!APP.starResp) return;
    const { star_key, star_meta, star_data, blind_meta } = APP.starResp;
    const cands = star_data.candidates || [];

    document.getElementById("wb-star-meta").textContent = `${star_meta.catalog_id || star_key} · ${star_meta.spectral_class}`;
    document.getElementById("wb-star-title").textContent = star_data.label || star_key;

    const revBtn = document.getElementById("wb-blind-reveal-btn");
    const blindBox = document.getElementById("wb-blind-box");
    blindBox.style.display = "none";
    if (blind_meta) {
      revBtn.style.display = "inline-flex";
      revBtn.onclick = () => {
        const best = cands[0];
        const kv = best ? best.ml.final_verdict : "NO TRANSIT DETECTED";
        blindBox.innerHTML = `<strong>NASA Ground Truth:</strong> ${blind_meta.ground_truth_text} (${blind_meta.fp_category}, P=${blind_meta.known_period.toFixed(3)} d) &nbsp;|&nbsp; <strong>KYBER Verdict:</strong> ${kv}`;
        blindBox.style.display = "block";
      };
    } else revBtn.style.display = "none";

    const mp = APP.starResp.mission_profile || {};
    const mBanner = document.getElementById("wb-mission-banner");
    if (mBanner) {
      const mBadge = mp.insufficient_evidence
        ? `<span class="verdict-pill verdict-insuff" style="padding:3px 10px;font-size:10.5px;">INSUFFICIENT EVIDENCE</span>`
        : `<span class="verdict-pill verdict-planet" style="padding:3px 10px;font-size:10.5px;">${mp.mission || "Kepler"} · SUFFICIENT BASELINE</span>`;
      mBanner.innerHTML = `<div><strong style="color:#38bdf8;">Mission Profile:</strong> ${mp.mission || "Kepler"} (${mp.cadence_desc || "29.4 min"}) · Baseline <strong>${mp.baseline_days ?? "—"} d</strong> &nbsp;|&nbsp; <span style="color:#94a3b8;">${mp.note || ""}</span></div>${mBadge}`;
    }

    const dossier = document.getElementById("wb-star-dossier");
    if (dossier) {
      const teff = Number(star_meta.teff_k || 5778).toFixed(0);
      const rStar = Number(star_meta.r_star_solar || 1.0).toFixed(2);
      const rho = Number(star_meta.rho_g_cm3 || 1.41).toFixed(2);
      const candPills = cands.map((c, i) => {
        const activeCls = i === APP.selectedCandIdx ? "active" : "";
        const dot = c.ml.final_verdict === "PLANET CANDIDATE" ? "#10b981" : (c.ml.final_verdict === "LIKELY FALSE POSITIVE" ? "#ef4444" : "#f59e0b");
        return `<button class="btn-pill ${activeCls}" data-wb-pill="${i}" style="font-size:11px;padding:5px 11px;"><span style="display:inline-block;width:7px;height:7px;border-radius:50%;background:${dot};margin-right:6px;"></span>#${c.candidate_index} · P=${c.period.toFixed(3)} d</button>`;
      }).join("") || `<span style="color:#94a3b8;font-size:11.5px;">0 detected periodic signals</span>`;
      dossier.innerHTML = `
        <div style="font-size:12px;color:#cbd5e1;font-family:var(--font-mono);">
          <strong style="color:#38bdf8;">HOST STAR:</strong> ${star_meta.spectral_class || "G-type"} · Teff=${teff} K · R★=${rStar} R☉ · ρ★=${rho} g/cm³
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;">${candPills}</div>
      `;
      dossier.querySelectorAll("[data-wb-pill]").forEach(b => b.addEventListener("click", () => {
        APP.selectedCandIdx = Number(b.dataset.wbPill);
        document.getElementById("wb-cand-select").value = String(APP.selectedCandIdx);
        renderWorkbench();
      }));
    }

    document.getElementById("wb-kpis").innerHTML = `
      <div class="glass-panel kpi-box"><div class="kpi-k">Target</div><div class="kpi-v">${star_data.label}</div></div>
      <div class="glass-panel kpi-box"><div class="kpi-k">Cadences</div><div class="kpi-v">${Number(star_data.n_points).toLocaleString()}</div></div>
      <div class="glass-panel kpi-box"><div class="kpi-k">Baseline</div><div class="kpi-v">${Number(star_data.time_span_days).toFixed(1)} d</div></div>
      <div class="glass-panel kpi-box"><div class="kpi-k">Signals Detected</div><div class="kpi-v">${cands.length}</div></div>
    `;

    const cSel = document.getElementById("wb-cand-select");
    cSel.innerHTML = cands.map((c, i) => `<option value="${i}">Cand #${c.candidate_index} · P=${c.period.toFixed(4)}d (${c.ml.final_verdict})</option>`).join("") || `<option value="-1">No candidates</option>`;
    cSel.value = String(Math.min(APP.selectedCandIdx, Math.max(cands.length - 1, 0)));

    // Plot Raw
    const raw = star_data.raw_series || {};
    Plotly.react("plot-wb-raw", [
      { x: raw.time, y: raw.flux, mode: "markers", marker: { size: 3, color: "rgba(148,163,184,0.55)" }, name: "Raw Flux" },
      { x: raw.time, y: raw.trend, mode: "lines", line: { color: "#f59e0b", width: 2 }, name: "Masked Biweight Trend" },
    ], plotLayout("Raw Light Curve + Transit-Safe Trend", { xaxis: { title: "Time (BJD / BTJD d)" }, yaxis: { title: "Normalized Flux" } }), PLOTLY_CFG);

    renderWorkbenchCleanPlot();
    if (cands.length > 0 && cands[APP.selectedCandIdx]) {
      renderWorkbenchCandidate(cands[APP.selectedCandIdx], star_key);
    } else {
      Plotly.react("plot-wb-folded", [], plotLayout(mp.insufficient_evidence ? "Insufficient Evidence (No Signal Above Threshold)" : "No Transit Candidate Detected"), PLOTLY_CFG);
      Plotly.react("plot-wb-bls", [], plotLayout("BLS Periodogram (No Peak Above Threshold)"), PLOTLY_CFG);
      Plotly.react("plot-wb-residuals", [], plotLayout("Model Residuals & Odd/Even (No Signal)"), PLOTLY_CFG);
      const vp = document.getElementById("wb-verdict-pill");
      vp.textContent = mp.insufficient_evidence ? "INSUFFICIENT EVIDENCE" : "0 SIGNALS";
      vp.className = "verdict-pill " + (mp.insufficient_evidence ? "verdict-insuff" : "");
      document.getElementById("wb-audit-metrics").innerHTML = `<div style="color:#94a3b8;font-size:12px;">${mp.note || "No periodic transit candidates detected."}</div>`;
      const eb = document.getElementById("wb-evidence-box");
      if (eb) eb.innerHTML = `<strong>Scientific Conclusion:</strong> ${mp.insufficient_evidence ? "Multi-sector stitching required before ruling out a planet." : "No periodic transit detected above SDE 7.5."}`;
      document.getElementById("wb-phys-props").innerHTML = "";
      document.getElementById("wb-gates-list").innerHTML = "";
    }
  }

  function renderWorkbenchCleanPlot() {
    const sd = APP.starResp?.star_data; if (!sd) return;
    const dc = sd.depth_comparison || {};
    if (dc.kyber_depth_ppm > 0) {
      const pct = Math.round(100 * dc.naive_depth_ppm / dc.kyber_depth_ppm);
      document.getElementById("wb-depth-pres").textContent = `KYBER: ${dc.kyber_depth_ppm.toFixed(1)} ppm vs Naive: ${dc.naive_depth_ppm.toFixed(1)} ppm (Naive keeps ${pct}%)`;
    }
    const traces = [];
    if (APP.detrendMode !== "kyber" && sd.naive_series) {
      traces.push({ x: sd.naive_series.time, y: sd.naive_series.flux, mode: "markers", marker: { size: 3, color: "rgba(244,63,94,0.55)" }, name: "Naive Median" });
    }
    if (APP.detrendMode !== "naive" && sd.clean_series) {
      traces.push({ x: sd.clean_series.time, y: sd.clean_series.flux, mode: "markers", marker: { size: 3, color: "rgba(56,189,248,0.75)" }, name: "KYBER Safe" });
    }
    Plotly.react("plot-wb-clean", traces, plotLayout("Detrended Flux Comparison", { xaxis: { title: "Time (d)" }, yaxis: { title: "Normalized Flux" } }), PLOTLY_CFG);
  }

  function renderWorkbenchCandidate(cand, starKey) {
    const f = cand.folded || {}, ml = cand.ml || {}, vet = cand.vetting || {}, phys = cand.physical || {};
    const durPh = cand.duration_days / Math.max(cand.period, 1e-6), hw = Math.min(0.45, Math.max(0.004, 2.5 * durPh));
    const ph = f.phase || [], fl = f.flux || [], mph = f.model_phase || [], mfl = f.model_flux || [];
    const xs = [], ys = [], mxs = [], mys = [];
    ph.forEach((v, i) => { if (Math.abs(v) <= hw) { xs.push(v); ys.push((fl[i] - 1) * 1e6); } });
    mph.forEach((v, i) => { if (Math.abs(v) <= hw) { mxs.push(v); mys.push((mfl[i] - 1) * 1e6); } });

    const traces = [
      { x: xs, y: ys, mode: "markers", marker: { size: 4, color: "rgba(148,163,184,0.55)" }, name: "Folded Cadences" },
      { x: mxs, y: mys, mode: "lines", line: { color: "#f59e0b", width: 2.5 }, name: "batman Fit" },
    ];
    if (document.getElementById("wb-gradcam-chk").checked && ml.gradcam_weights) {
      const g = ml.gradcam_weights, gx = g.map((_, i) => -hw + (i / (g.length - 1)) * 2 * hw);
      const yMin = ys.length ? Math.min(...ys) : -400, yMax = ys.length ? Math.max(...ys) : 400;
      traces.unshift({ x: gx, y: [yMin, yMax], z: [g, g], type: "heatmap", opacity: 0.45, colorscale: "Jet", showscale: false, name: "Grad-CAM" });
    }
    Plotly.react("plot-wb-folded", traces, plotLayout(`Phase-Folded Transit (P = ${cand.period.toFixed(5)} d)`, { xaxis: { title: "Orbital Phase" }, yaxis: { title: "Relative Flux (ppm)" } }), PLOTLY_CFG);

    // Detailed Per-Planet Graph 1: BLS/TLS Periodogram & Harmonics
    const bls = cand.bls_periodogram || {};
    const bp = bls.periods || [], bpow = bls.power || [];
    if (bp.length > 2) {
      const maxPwr = Math.max(...bpow, 1e-6);
      const halfP = cand.period * 0.5, dblP = cand.period * 2.0;
      const pTraces = [
        { x: bp, y: bpow, mode: "lines", line: { color: "#38bdf8", width: 1.6 }, fill: "tozeroy", fillcolor: "rgba(56,189,248,0.12)", name: "BLS Power" },
        { x: [cand.period, cand.period], y: [0, maxPwr * 1.05], mode: "lines", line: { color: "#10b981", width: 2, dash: "dash" }, name: `Locked P=${cand.period.toFixed(3)} d` },
      ];
      if (halfP >= Math.min(...bp)) pTraces.push({ x: [halfP, halfP], y: [0, maxPwr * 0.85], mode: "lines", line: { color: "#f59e0b", width: 1.2, dash: "dot" }, name: `P/2 (${halfP.toFixed(2)} d)` });
      if (dblP <= Math.max(...bp)) pTraces.push({ x: [dblP, dblP], y: [0, maxPwr * 0.85], mode: "lines", line: { color: "#a855f7", width: 1.2, dash: "dot" }, name: `2P (${dblP.toFixed(2)} d)` });
      Plotly.react("plot-wb-bls", pTraces, plotLayout(
        `Periodogram Power Spectrum (TLS SDE=${cand.sde.toFixed(1)} · BLS SDE=${Number(cand.bls_sde || cand.sde).toFixed(1)})`,
        { xaxis: { title: "Orbital Period (days)" }, yaxis: { title: "BLS Power" } }
      ), PLOTLY_CFG);
    } else {
      Plotly.react("plot-wb-bls", [], plotLayout("BLS Periodogram Unavailable"), PLOTLY_CFG);
    }

    // Detailed Per-Planet Graph 2: Transit Fit Residuals & Odd/Even Verification
    const resX = [], resY = [];
    if (mph.length > 2) {
      xs.forEach((px, i) => {
        let nearest = 1.0, bestD = 999;
        for (let j = 0; j < mxs.length; j++) {
          const d = Math.abs(px - mxs[j]);
          if (d < bestD) { bestD = d; nearest = mys[j]; }
        }
        resX.push(px);
        resY.push(ys[i] - nearest);
      });
    }
    const rmsRes = resY.length ? Math.sqrt(resY.reduce((a, b) => a + b * b, 0) / resY.length) : 0;
    const oeStr = `Odd ${Number(cand.depth_odd_ppm || cand.depth_ppm).toFixed(0)} vs Even ${Number(cand.depth_even_ppm || cand.depth_ppm).toFixed(0)} ppm (${Number(cand.odd_even_mismatch || 0).toFixed(2)}σ)`;
    Plotly.react("plot-wb-residuals", [
      { x: resX, y: resY, mode: "markers", marker: { size: 4, color: "rgba(56,189,248,0.75)" }, name: "Flux − Model Residual" },
      { x: resX.length ? [Math.min(...resX), Math.max(...resX)] : [-0.05, 0.05], y: [0, 0], mode: "lines", line: { color: "#10b981", width: 1.5, dash: "dash" }, name: "Zero Residual" },
    ], plotLayout(
      `Fit Residuals (RMS=${rmsRes.toFixed(0)} ppm) · ${oeStr}`,
      { xaxis: { title: "Orbital Phase" }, yaxis: { title: "Residual (ppm)" } }
    ), PLOTLY_CFG);

    const vPill = document.getElementById("wb-verdict-pill");
    const displayVerdict = cand.insufficient_evidence ? "INSUFFICIENT EVIDENCE" : ml.final_verdict;
    vPill.textContent = displayVerdict;
    vPill.className = "verdict-pill " + (
      cand.insufficient_evidence ? "verdict-insuff" :
      (ml.final_verdict === "PLANET CANDIDATE" ? "verdict-planet" : (ml.final_verdict === "LIKELY FALSE POSITIVE" ? "verdict-fp" : "verdict-review"))
    );

    const perErr = Number(cand.period_err || 0.0001);
    document.getElementById("wb-audit-metrics").innerHTML = `
      <div class="kpi-strip-4">
        <div class="glass-panel kpi-box"><div class="kpi-k">Period (±1σ)</div><div class="kpi-v" style="font-size:14.5px;">${cand.period.toFixed(5)} ± ${perErr.toFixed(5)} d</div></div>
        <div class="glass-panel kpi-box"><div class="kpi-k">Depth (β adj ±1σ)</div><div class="kpi-v" style="font-size:14.5px;">${cand.depth_ppm.toFixed(1)} ± ${cand.depth_ppm_err.toFixed(1)} ppm</div></div>
        <div class="glass-panel kpi-box"><div class="kpi-k">Duration (β adj ±1σ)</div><div class="kpi-v" style="font-size:14.5px;">${cand.duration_hours.toFixed(2)} ± ${cand.duration_hours_err.toFixed(2)} h</div></div>
        <div class="glass-panel kpi-box"><div class="kpi-k">SNR · SDE</div><div class="kpi-v" style="font-size:14.5px;">${cand.snr.toFixed(1)} · ${cand.sde.toFixed(1)}</div></div>
      </div>
    `;
    const evBox = document.getElementById("wb-evidence-box");
    if (evBox) {
      const bHtml = (cand.evidence_bullets || []).map(b => `<li>${b}</li>`).join("");
      const insufLine = cand.insufficient_reason ? `<div style="color:#7dd3fc;margin-top:4px;"><strong>Baseline Caveat:</strong> ${cand.insufficient_reason}</div>` : "";
      evBox.innerHTML = `<div style="font-weight:700;color:#fff;margin-bottom:4px;">Scientific Evidence &amp; Conclusion</div><ul style="margin:0 0 6px 16px;padding:0;line-height:1.45;">${bHtml}</ul><div><strong>Conclusion:</strong> ${cand.scientific_conclusion || ""}</div>${insufLine}`;
    }
    document.getElementById("wb-phys-props").innerHTML = `
      <div class="kpi-strip-4">
        <div class="glass-panel kpi-box"><div class="kpi-k">Radius</div><div class="kpi-v" style="font-size:16px;">${phys.rp_rearth ?? "—"} R⊕</div><div class="kpi-s">${phys.size_class || ""}</div></div>
        <div class="glass-panel kpi-box"><div class="kpi-k">Orbit a</div><div class="kpi-v" style="font-size:16px;">${phys.a_au ?? "—"} AU</div><div class="kpi-s">a/R*=${phys.a_rs ?? "—"}</div></div>
        <div class="glass-panel kpi-box"><div class="kpi-k">Teq (A_B=0.3)</div><div class="kpi-v" style="font-size:16px;">${phys.teq_k ?? "—"} K</div><div class="kpi-s">${phys.teq_tag || ""}</div></div>
        <div class="glass-panel kpi-box"><div class="kpi-k">Insolation / HZ</div><div class="kpi-v" style="font-size:16px;">${phys.insolation_earth ?? "—"} S⊕</div><div class="kpi-s">${phys.hz_status || ""}</div></div>
      </div>
    `;
    document.getElementById("wb-gates-list").innerHTML = (vet.gates || []).map(g => `
      <div class="gate-card ${g.flagged ? (g.severity === "HARD" ? "hard" : "soft") : ""}">
        <div style="display:flex;justify-content:space-between;font-weight:700;font-size:12px;">
          <span>${g.flagged ? (g.severity === "HARD" ? "🔴" : "🟠") : "🟢"} ${g.name}</span>
          <span>${g.flagged ? "FLAG" : "PASS"} [${g.severity}]</span>
        </div>
        <div style="font-size:11px;color:#cbd5e1;margin-top:2px;">${g.reason}</div>
      </div>
    `).join("");

    Plotly.react("plot-wb-gauge", [{
      type: "indicator", mode: "gauge+number", value: ml.calibrated_score,
      number: { suffix: "/100", font: { size: 26, color: "#fff" } },
      title: { text: "Calibrated Score", font: { size: 12, color: "#94a3b8" } },
      gauge: { axis: { range: [0, 100] }, bar: { color: ml.final_verdict === "PLANET CANDIDATE" ? "#10b981" : (ml.final_verdict === "LIKELY FALSE POSITIVE" ? "#ef4444" : "#f59e0b") } }
    }], { ...PLOTLY_BASE, margin: { l: 20, r: 20, t: 35, b: 10 } }, PLOTLY_CFG);

    const sh = Object.entries(ml.shap_values || {}).sort((a, b) => Math.abs(a[1]) - Math.abs(b[1]));
    Plotly.react("plot-wb-shap", [{
      type: "bar", orientation: "h", x: sh.map(x => x[1]), y: sh.map(x => x[0]),
      marker: { color: sh.map(x => x[1] >= 0 ? "#10b981" : "#ef4444") },
    }], plotLayout("SHAP Feature Drivers", { margin: { l: 125, r: 16, t: 36, b: 36 } }), PLOTLY_CFG);

    document.getElementById("wb-dl-html").href = `/api/star/${encodeURIComponent(starKey)}/report?cand_idx=${cand.candidate_index}`;
    document.getElementById("wb-dl-json").onclick = () => downloadBlob(JSON.stringify(cand, null, 2), `${starKey}_cand${cand.candidate_index}.json`, "application/json");
    document.getElementById("wb-dl-csv").onclick = () => {
      const hdr = "star,candidate_index,period,depth_ppm,duration_hours,snr,score,verdict\n";
      const row = `${starKey},${cand.candidate_index},${cand.period},${cand.depth_ppm},${cand.duration_hours},${cand.snr},${ml.calibrated_score},${ml.final_verdict}\n`;
      downloadBlob(hdr + row, `${starKey}_cand${cand.candidate_index}.csv`, "text/csv");
    };
  }

  function downloadBlob(text, filename, mime) {
    const b = new Blob([text], { type: mime }), u = URL.createObjectURL(b), a = document.createElement("a");
    a.href = u; a.download = filename; a.click(); URL.revokeObjectURL(u);
  }

  // ==================== TRIAGE QUEUE ====================
  async function ensureTriageLoaded() {
    if (!APP.triageData) {
      const r = await fetch("/api/triage");
      APP.triageData = await r.json();
    }
    renderTriage();
  }

  function renderTriage() {
    if (!APP.triageData) return;
    const bName = document.getElementById("tr-batch-select").value;
    const b = APP.triageData.batches?.[bName];
    if (!b) return;
    const minS = Number(document.getElementById("tr-minscore").value);
    const rows = (b.rows || []).filter(r => APP.triageVerdicts.has(r.verdict) && r.calibrated_score >= minS);

    document.getElementById("tr-kpis").innerHTML = `
      <div class="glass-panel kpi-box"><div class="kpi-k">Stars Scanned</div><div class="kpi-v">${b.n_stars_scanned}</div></div>
      <div class="glass-panel kpi-box"><div class="kpi-k">Candidates Ranked</div><div class="kpi-v">${rows.length}</div></div>
      <div class="glass-panel kpi-box"><div class="kpi-k">Throughput</div><div class="kpi-v">${b.throughput_stars_per_min} /min</div></div>
      <div class="glass-panel kpi-box"><div class="kpi-k">Planet Candidates</div><div class="kpi-v">${b.n_planet_candidates}</div></div>
      <div class="glass-panel kpi-box"><div class="kpi-k">NASA Agreement %</div><div class="kpi-v">${b.nasa_agreement_pct}%</div><div class="kpi-s">${b.n_agree}/${b.n_resolved} resolved</div></div>
    `;
    const tbody = document.getElementById("tr-tbody");
    tbody.innerHTML = rows.map(r => `
      <tr data-sid="${r.star_id}">
        <td><strong>${r.star_id}</strong></td><td>${r.mission}</td><td>${r.period_days}</td><td>${r.depth_ppm}</td>
        <td>${r.duration_hours}</td><td>${r.size_class}</td><td>${r.snr}</td><td><strong>${r.calibrated_score}</strong></td>
        <td>${r.verdict}</td><td style="max-width:220px;font-size:11px;color:#94a3b8;">${r.top_flag_reason}</td>
        <td>${r.nasa_disposition} (${r.nasa_catalog_id})</td>
        <td><strong>${r.agrees_with_nasa}</strong></td>
        <td><button class="btn-pill" style="padding:2px 8px;font-size:10px;" data-jump-wb="${r.star_id}">Inspect →</button></td>
      </tr>
    `).join("");
    tbody.querySelectorAll("[data-jump-wb]").forEach(btn => btn.addEventListener("click", e => {
      e.stopPropagation(); jumpToAnalysis("workbench", btn.dataset.jumpWb);
    }));
    tbody.querySelectorAll("tr").forEach(tr => tr.addEventListener("click", () => jumpToAnalysis("workbench", tr.dataset.sid)));
    document.getElementById("tr-dl-csv").onclick = () => {
      const hdr = "star_id,mission,period_days,depth_ppm,score,verdict,nasa_disposition,agrees\n";
      const csv = rows.map(r => `${r.star_id},${r.mission},${r.period_days},${r.depth_ppm},${r.calibrated_score},${r.verdict},${r.nasa_disposition},${r.agrees_with_nasa}`).join("\n");
      downloadBlob(hdr + csv, "kyber_triage_queue.csv", "text/csv");
    };
  }

  // ==================== ADVERSARIAL STRESS LAB ====================
  async function ensureStressLabLoaded() {
    if (!APP.stressCache) {
      const r = await fetch("/public/data/stress_lab.json");
      APP.stressCache = await r.json();
    }
    const scens = APP.stressCache?.scenarios || {};
    const row = document.getElementById("sb-presets-row");
    if (row && !row.dataset.wired) {
      row.dataset.wired = "1";
      row.innerHTML = Object.entries(scens).map(([k, v]) => `<button class="btn-pill" data-stress-preset="${k}">${v.preset_title}</button>`).join("");
      row.querySelectorAll("[data-stress-preset]").forEach(btn => btn.addEventListener("click", () => {
        row.querySelectorAll("[data-stress-preset]").forEach(b => b.classList.toggle("active", b === btn));
        const sc = scens[btn.dataset.stressPreset];
        if (sc) renderStressResult(sc);
      }));
      const firstBtn = row.querySelector("[data-stress-preset]");
      if (firstBtn) firstBtn.click();
    }
  }

  function renderStressResult(d) {
    const area = document.getElementById("sb-results-area");
    const met = d.metrics || {}, m = d.matched, inj = d.injected || {};
    const perErrTxt = met.period_error_days !== null && met.period_error_days !== undefined
      ? `${met.period_error_days.toFixed(5)} d (${met.period_error_ppm.toFixed(0)} ppm)` : "— (Missed)";
    area.innerHTML = `
      <div class="kpi-strip-4" style="margin-bottom:12px;">
        <div class="glass-panel kpi-box"><div class="kpi-k">Detection Rate</div><div class="kpi-v">${(100 * (met.detection_rate || 0)).toFixed(0)}%</div><div class="kpi-s">${met.n_recovered_signals} signal(s) found</div></div>
        <div class="glass-panel kpi-box"><div class="kpi-k">False-Positive Rate</div><div class="kpi-v">${(100 * (met.false_positive_rate || 0)).toFixed(0)}%</div><div class="kpi-s">${m ? m.verdict : "Sub-threshold"}</div></div>
        <div class="glass-panel kpi-box"><div class="kpi-k">Depth Preservation</div><div class="kpi-v">${(met.depth_preservation_pct || 0).toFixed(1)}%</div><div class="kpi-s">Inj ${Number(inj.depth_ppm || 0).toFixed(0)} → Rec ${m ? m.depth_ppm.toFixed(0) : "0"} ppm</div></div>
        <div class="glass-panel kpi-box"><div class="kpi-k">Period Error</div><div class="kpi-v" style="font-size:14.5px;">${perErrTxt}</div><div class="kpi-s">Inj P = ${Number(inj.period || 0).toFixed(2)} d</div></div>
      </div>
      <div class="glass-panel" style="padding:10px 14px; margin-bottom:12px; font-size:12.5px; color:#e2e8f0; border-color:rgba(56,189,248,0.28);">
        <strong style="color:#38bdf8;">Survival / Failure Diagnosis:</strong> ${d.plain_english_summary || ""}
      </div>
      <div class="plot-grid-2">
        <div id="plot-sb-raw" style="height:290px;"></div>
        <div id="plot-sb-folded" style="height:290px;"></div>
      </div>
    `;
    const raw = d.raw_series || {}, cln = d.clean_series || {};
    Plotly.react("plot-sb-raw", [
      { x: raw.time, y: raw.flux, mode: "markers", marker: { size: 3, color: "rgba(148,163,184,0.5)" }, name: "Attacked Raw Flux" },
      { x: cln.time, y: cln.flux, mode: "markers", marker: { size: 3, color: "rgba(56,189,248,0.75)" }, name: "KYBER Cleaned" },
    ], plotLayout("Perturbed Input vs. Transit-Safe Cleaned Flux"), PLOTLY_CFG);

    if (m && m.folded) {
      const f = m.folded;
      Plotly.react("plot-sb-folded", [
        { x: f.phase, y: (f.flux || []).map(v => (v - 1) * 1e6), mode: "markers", marker: { size: 3, color: "rgba(148,163,184,0.5)" }, name: "Folded Flux" },
        { x: f.model_phase, y: (f.model_flux || []).map(v => (v - 1) * 1e6), mode: "lines", line: { color: "#f59e0b", width: 2.5 }, name: "batman Fit" },
      ], plotLayout(`Recovered Transit (P=${m.period.toFixed(4)} d · Score ${m.calibrated_score.toFixed(1)})`, { xaxis: { range: [-0.08, 0.08] } }), PLOTLY_CFG);
    } else {
      Plotly.react("plot-sb-folded", [], plotLayout("No Transit Recovered Above SDE ≥ 7.5"), PLOTLY_CFG);
    }
  }

  async function runSandbox() {
    const area = document.getElementById("sb-results-area");
    area.innerHTML = "Injecting adversarial perturbations & running full KYBER pipeline live...";
    const body = {
      base_star: document.getElementById("sb-star").value,
      depth_ppm: Number(document.getElementById("sb-depth").value),
      period: Number(document.getElementById("sb-period").value),
      impact_b: Number(document.getElementById("sb-b").value),
      noise_multiplier: Number(document.getElementById("sb-noise").value),
      stellar_rotation: document.getElementById("atk-rotation").checked,
      stellar_flares: document.getElementById("atk-flares").checked,
      downlink_gaps: document.getElementById("atk-gaps").checked,
      shallow_earth: document.getElementById("atk-shallow").checked,
      eb_impostor: document.getElementById("atk-eb").checked,
      multi_planet: document.getElementById("atk-multi").checked,
    };
    try {
      const r = await fetch("/api/stress", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      if (!r.ok) throw new Error(`Stress simulation error (${r.status})`);
      const d = await r.json();
      renderStressResult(d);
    } catch (err) {
      area.innerHTML = `<div style="color:#fca5a5;">Failed running live stress simulation: ${err.message}</div>`;
    }
  }

  // ==================== MODEL & PROOF ====================
  async function ensureBenchmarksLoaded() {
    if (!APP.benchmarksData) {
      const r = await fetch("/api/benchmarks");
      APP.benchmarksData = await r.json();
    }
    const bm = APP.benchmarksData, koi = bm.koi_holdout, inj = bm.injection_recovery, uns = bm.unseen_generalization;
    document.getElementById("pr-kpis").innerHTML = `
      <div class="glass-panel kpi-box"><div class="kpi-k">Held-Out KOI PR-AUC</div><div class="kpi-v">${koi.pr_auc.toFixed(4)}</div></div>
      <div class="glass-panel kpi-box"><div class="kpi-k">Precision / Recall</div><div class="kpi-v">${koi.precision.toFixed(3)} / ${koi.recall.toFixed(3)}</div></div>
      <div class="glass-panel kpi-box"><div class="kpi-k">Synthetic Recovery (SNR ≥ 7.1)</div><div class="kpi-v">${(100 * inj.recovery_rate_snr_ge_7_1).toFixed(1)}%</div></div>
      <div class="glass-panel kpi-box"><div class="kpi-k">Unseen Kepler PR-AUC</div><div class="kpi-v">${uns.kepler.pr_auc.toFixed(4)}</div></div>
    `;
    document.getElementById("pr-transparency-note").innerHTML = `
      <strong>Zero NASA Disposition Flags Used:</strong> Models train strictly without <code>koi_fpflag_*</code>, <code>koi_disposition</code>, or <code>koi_score</code>.
      KOI holdout split has <strong>${(100 * koi.meta.positive_rate_test).toFixed(1)}%</strong> confirmed planets (random PR-AUC baseline = <strong>${koi.meta.positive_rate_test.toFixed(3)}</strong>).
    `;
    Plotly.react("plot-pr-curve", [
      { x: koi.pr_curve.recall, y: koi.pr_curve.precision, mode: "lines", fill: "tozeroy", line: { color: "#38bdf8", width: 2.5 }, name: `PR-AUC ${koi.pr_auc.toFixed(4)}` },
    ], plotLayout("Held-Out KOI Precision-Recall Curve", { xaxis: { title: "Recall" }, yaxis: { title: "Precision", range: [0, 1.05] } }), PLOTLY_CFG);

    const cm = koi.confusion_matrix;
    Plotly.react("plot-pr-cm", [{
      type: "heatmap", z: cm, x: ["FP (0)", "Planet (1)"], y: ["FP (0)", "Planet (1)"],
      text: cm.map(r => r.map(String)), texttemplate: "%{text}", showscale: false, colorscale: [[0, "#0f172a"], [1, "#38bdf8"]]
    }], plotLayout(`KOI Confusion Matrix (n=${koi.meta.n_test})`), PLOTLY_CFG);

    Plotly.react("plot-pr-inj", [{
      type: "heatmap", z: inj.recovery_matrix, x: inj.periods_days.map(p => `${p}d`), y: inj.depths_ppm.map(d => `${d}ppm`),
      colorscale: [[0, "#7f1d1d"], [1, "#059669"]], showscale: false
    }], plotLayout(`10×10 Synthetic Injection-Recovery (${(100 * inj.recovery_rate_snr_ge_7_1).toFixed(1)}% at SNR ≥ 7.1)`), PLOTLY_CFG);

    const uk = uns.kepler, ut = uns.tess, mN = ["PR-AUC", "Precision", "Recall", "F1"];
    Plotly.react("plot-pr-missions", [
      { type: "bar", name: `Unseen Kepler (n=${uk.n_stars})`, x: mN, y: [uk.pr_auc, uk.precision, uk.recall, uk.f1], marker: { color: "#38bdf8" } },
      { type: "bar", name: `Unseen TESS (n=${ut.n_stars})`, x: mN, y: [ut.pr_auc, ut.precision, ut.recall, ut.f1], marker: { color: "#10b981" } },
    ], plotLayout("Unseen Raw Light-Curve Generalization", { barmode: "group", yaxis: { range: [0, 1.1] } }), PLOTLY_CFG);

    const fpEnts = [...Object.entries(uk.fp_rejection_by_category).map(([k, v]) => [`Kepler: ${k}`, 100 * v.rejection_rate]),
                    ...Object.entries(ut.fp_rejection_by_category).map(([k, v]) => [`TESS: ${k}`, 100 * v.rejection_rate])];
    Plotly.react("plot-pr-fp", [{
      type: "bar", orientation: "h", x: fpEnts.map(x => x[1]), y: fpEnts.map(x => x[0]), marker: { color: "#f59e0b" }
    }], plotLayout("Unseen FP Rejection Rate (%)", { xaxis: { range: [0, 105] }, margin: { l: 165, r: 16, t: 36, b: 36 } }), PLOTLY_CFG);

    const misses = (uns.per_star_results || []).filter(r => Number(r.label) !== Number(r.star_pred));
    document.getElementById("pr-misses-table").innerHTML = `
      <thead><tr><th>Mission</th><th>Star ID</th><th>Ground Truth</th><th>Period (d)</th><th>Depth (ppm)</th><th>KYBER Verdict</th></tr></thead>
      <tbody>${misses.map(m => `<tr><td>${m.mission}</td><td>${m.target_id}</td><td>${m.label === 1 ? "Confirmed" : m.fp_category}</td><td>${m.known_period.toFixed(3)}</td><td>${m.known_depth_ppm.toFixed(0)}</td><td>${m.best_verdict}</td></tr>`).join("")}</tbody>
    `;

    // Cross-Mission Intelligence Table
    const cmData = bm.cross_mission || {};
    if (cmData.kepler && cmData.tess) {
      const ck = cmData.kepler, ct = cmData.tess;
      document.getElementById("pr-mission-diag").textContent = cmData.diagnosis || "";
      document.getElementById("pr-cross-mission").innerHTML = `
        <thead><tr><th>Metric</th><th>Kepler (2-Quarter)</th><th>TESS (1-Sector)</th></tr></thead>
        <tbody>
          <tr><td>Median Observation Baseline</td><td>${ck.median_baseline_days} d</td><td>${ct.median_baseline_days} d</td></tr>
          <tr><td>Cadence</td><td>${ck.cadence_min}</td><td>${ct.cadence_min}</td></tr>
          <tr><td>Median Detected SNR</td><td>${ck.median_snr}</td><td>${ct.median_snr}</td></tr>
          <tr><td>Held-Out / Unseen PR-AUC</td><td><strong>${ck.koi_pr_auc}</strong> (KOI) / <strong>${ck.unseen_pr_auc}</strong> (Unseen)</td><td><strong>${ct.unseen_pr_auc}</strong> (Unseen)</td></tr>
          <tr><td>Precision / Recall</td><td>${ck.precision} / ${ck.recall}</td><td>${ct.precision} / ${ct.recall}</td></tr>
          <tr><td>False-Positive Rejection</td><td>${ck.fp_rejection}</td><td>${ct.fp_rejection}</td></tr>
          <tr><td>Calibration / Baseline Note</td><td>ECE = ${ck.calibration_ece}</td><td>${ct.calibration_ece}</td></tr>
        </tbody>
      `;
    }

    // Calibration Reliability Diagram + Brier / ECE
    const cal = bm.calibration;
    if (cal) {
      document.getElementById("pr-cal-kpis").innerHTML = `
        <div class="glass-panel kpi-box"><div class="kpi-k">Brier Score</div><div class="kpi-v">${cal.brier_score.toFixed(4)}</div></div>
        <div class="glass-panel kpi-box"><div class="kpi-k">Calibration ECE</div><div class="kpi-v">${cal.ece.toFixed(4)}</div></div>
        <div class="glass-panel kpi-box"><div class="kpi-k">Holdout Signals</div><div class="kpi-v">${cal.n_samples}</div></div>
        <div class="glass-panel kpi-box"><div class="kpi-k">Bins</div><div class="kpi-v">${cal.n_bins}</div></div>
      `;
      const xsC = [], ysC = [];
      cal.mean_predicted.forEach((mp, i) => {
        if (cal.fraction_of_positives[i] !== null) { xsC.push(mp); ysC.push(cal.fraction_of_positives[i]); }
      });
      Plotly.react("plot-pr-cal", [
        { x: [0, 1], y: [0, 1], mode: "lines", line: { dash: "dash", color: "#64748b", width: 1.5 }, name: "Perfect Calibration" },
        { x: xsC, y: ysC, mode: "lines+markers", line: { color: "#38bdf8", width: 2.5 }, marker: { size: 7, color: "#10b981" }, name: "KYBER Isotonic" },
      ], plotLayout("10-Bin Probability Calibration Curve", { xaxis: { title: "Predicted Prob", range: [0, 1] }, yaxis: { title: "Observed Fraction", range: [0, 1.05] } }), PLOTLY_CFG);
    }

    // Model Competition & Ablation Table
    const abl = bm.ablation || [];
    if (abl.length) {
      document.getElementById("pr-ablation-table").innerHTML = `
        <thead><tr><th>Pipeline / Model Variant</th><th>Precision</th><th>Recall</th><th>PR-AUC</th><th>FPR</th><th>Med. Time</th></tr></thead>
        <tbody>${abl.map(r => `<tr><td><strong>${r.model}</strong></td><td>${r.precision.toFixed(3)}</td><td>${r.recall.toFixed(3)}</td><td><strong>${r.pr_auc.toFixed(3)}</strong></td><td>${r.fpr.toFixed(3)}</td><td>${r.median_runtime_sec.toFixed(2)}s</td></tr>`).join("")}</tbody>
      `;
    }
  }

  // ==================== BOOTSTRAP ====================
  async function boot() {
    document.querySelectorAll(".top-navbar .nav-pill").forEach(b => b.addEventListener("click", () => switchView(b.dataset.view)));
    document.querySelectorAll("#analysis-subnav .nav-pill").forEach(b => b.addEventListener("click", () => switchSubView(b.dataset.sub)));
    document.getElementById("btn-news-to-anatomy").addEventListener("click", () => switchView("anatomy"));

    document.getElementById("wb-cand-select").addEventListener("change", e => {
      APP.selectedCandIdx = Number(e.target.value);
      renderWorkbench();
      syncAnatomyToStar();
    });
    document.querySelectorAll("[data-detrend]").forEach(b => b.addEventListener("click", () => {
      APP.detrendMode = b.dataset.detrend;
      document.querySelectorAll("[data-detrend]").forEach(x => x.classList.toggle("active", x === b));
      renderWorkbenchCleanPlot();
    }));
    document.getElementById("wb-gradcam-chk").addEventListener("change", () => {
      const c = APP.starResp?.star_data?.candidates?.[APP.selectedCandIdx];
      if (c) renderWorkbenchCandidate(c, APP.starKey);
    });
    document.getElementById("wb-rerun-btn").addEventListener("click", async () => {
      const r = await fetch(`/api/star/${encodeURIComponent(APP.starKey)}/rerun`, { method: "POST" });
      APP.starResp = await r.json(); renderWorkbench(); updateDesktopScene(APP.starResp.orbital_payload); syncAnatomyToStar();
    });
    document.getElementById("wb-csv-input").addEventListener("change", async e => {
      const f = e.target.files?.[0]; if (!f) return;
      const fd = new FormData(); fd.append("file", f);
      const r = await fetch("/api/upload", { method: "POST", body: fd });
      APP.starResp = await r.json(); APP.starKey = APP.starResp.star_key; renderWorkbench(); updateDesktopScene(APP.starResp.orbital_payload); syncAnatomyToStar();
    });

    document.getElementById("tr-batch-select").addEventListener("change", renderTriage);
    document.getElementById("tr-minscore").addEventListener("input", e => {
      document.getElementById("tr-minscore-val").textContent = e.target.value; renderTriage();
    });
    document.querySelectorAll("[data-tv]").forEach(b => b.addEventListener("click", () => {
      if (APP.triageVerdicts.has(b.dataset.tv)) { APP.triageVerdicts.delete(b.dataset.tv); b.classList.remove("active"); }
      else { APP.triageVerdicts.add(b.dataset.tv); b.classList.add("active"); }
      renderTriage();
    }));

    document.getElementById("sb-depth").addEventListener("input", e => { document.getElementById("sb-depth-val").textContent = e.target.value + " ppm"; });
    document.getElementById("sb-period").addEventListener("input", e => { document.getElementById("sb-period-val").textContent = Number(e.target.value).toFixed(2) + " d"; });
    document.getElementById("sb-b").addEventListener("input", e => { document.getElementById("sb-b-val").textContent = Number(e.target.value).toFixed(2); });
    document.getElementById("sb-noise").addEventListener("input", e => { document.getElementById("sb-noise-val").textContent = Number(e.target.value).toFixed(1) + "×"; });
    document.getElementById("sb-run-btn").addEventListener("click", runSandbox);

    const facade = document.getElementById("nasa-video-facade");
    if (facade) {
      facade.addEventListener("click", () => {
        const vid = facade.dataset.ytId || "Q4KjvPIbgMI";
        facade.innerHTML = `<iframe src="https://www.youtube-nocookie.com/embed/${vid}?autoplay=1&rel=0" title="NASA's New Planet Hunter: TESS" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture" allowfullscreen></iframe>`;
      }, { once: true });
    }

    // Hide top navbar when scrolling down; show when scrolling up or near top
    const navbarEl = document.querySelector(".top-navbar");
    if (navbarEl) {
      let lastScrollY = window.scrollY || 0;
      let scrollTicking = false;
      window.addEventListener("scroll", () => {
        if (scrollTicking) return;
        scrollTicking = true;
        requestAnimationFrame(() => {
          const curY = window.scrollY || 0;
          const delta = curY - lastScrollY;
          if (curY <= 48) {
            navbarEl.classList.remove("nav-hidden");
          } else if (delta > 8) {
            navbarEl.classList.add("nav-hidden");
          } else if (delta < -8) {
            navbarEl.classList.remove("nav-hidden");
          }
          lastScrollY = curY;
          scrollTicking = false;
        });
      }, { passive: true });
    }

    const starsRes = await fetch("/api/stars");
    const starsData = await starsRes.json();
    APP.starList = starsData.stars || [];
    const sel = document.getElementById("global-star-select");
    sel.innerHTML = APP.starList.map(s => `<option value="${s.key}">${s.short_label}</option>`).join("");
    sel.addEventListener("change", () => loadStar(sel.value));

    setupAnatomy();
    await Promise.all([loadStar("Kepler-10"), loadNewsGallery()]);
  }

  boot().catch(err => console.error("KYBER boot error:", err));
})();
