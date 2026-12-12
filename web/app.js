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

  // ==================== NAVIGATION & STAR LOADING ====================
  function switchView(viewName) {
    APP.view = viewName;
    document.querySelectorAll(".view-section").forEach(el => el.classList.remove("active"));
    document.getElementById(`view-${viewName}`).classList.add("active");
    document.querySelectorAll(".top-navbar .nav-pill").forEach(b => b.classList.toggle("active", b.dataset.view === viewName));
    if (viewName === "analysis") {
      if (APP.subView === "workbench") renderWorkbench();
      if (APP.subView === "triage") ensureTriageLoaded();
      if (APP.subView === "proof") ensureBenchmarksLoaded();
    }
    if (viewName === "desktop") onDesktopResize();
  }

  function switchSubView(subName) {
    APP.subView = subName;
    document.querySelectorAll("#analysis-subnav .nav-pill").forEach(b => b.classList.toggle("active", b.dataset.sub === subName));
    document.querySelectorAll(".sub-pane").forEach(p => p.classList.remove("active"));
    document.getElementById(`pane-${subName}`).classList.add("active");
    if (subName === "workbench") renderWorkbench();
    if (subName === "triage") ensureTriageLoaded();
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
      speedDaysPerSec: 0.145, selectedPin: null,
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

  function makeEarthTexture() {
    const c = document.createElement("canvas"); c.width = 256; c.height = 128;
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#1d4ed8"; ctx.fillRect(0, 0, 256, 128);
    let s = 424242;
    const rand = () => { s = (s * 16807) % 2147483647; return (s - 1) / 2147483646; };
    for (let i = 0; i < 42; i++) {
      ctx.fillStyle = rand() > 0.35 ? "#15803d" : "#ca8a04";
      ctx.beginPath(); ctx.ellipse(rand() * 256, 18 + rand() * 92, 8 + rand() * 18, 5 + rand() * 12, rand() * 3, 0, Math.PI * 2); ctx.fill();
    }
    return new THREE.CanvasTexture(c);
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

  function initDesktop3D() {
    if (D3D.initialized) return;
    D3D.initialized = true;
    const container = document.getElementById("webgl-container");
    const w = container.clientWidth || 1280;
    const h = container.clientHeight || 760;

    D3D.HERO_LOOK_AT = new THREE.Vector3(-1.2, -0.3, 0.0);
    D3D.HERO_CAM_POS = new THREE.Vector3(-1.2, 1.2, 22.0);
    D3D.scene = new THREE.Scene();
    D3D.camera = new THREE.PerspectiveCamera(42, w / h, 0.1, 2000);
    D3D.camera.position.copy(D3D.HERO_CAM_POS);

    D3D.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: "high-performance" });
    D3D.renderer.setSize(w, h);
    D3D.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    container.appendChild(D3D.renderer.domElement);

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

    D3D.starUniforms = { uTime: { value: 0 }, uColor: { value: new THREE.Color("#fff1c7") }, uDim: { value: 1.0 } };
    const starMat = new THREE.ShaderMaterial({
      uniforms: D3D.starUniforms,
      vertexShader: `varying vec3 vNormal; varying vec3 vViewPos; varying vec3 vPos;
        void main(){ vPos=position; vec4 mv=modelViewMatrix*vec4(position,1.0); vViewPos=-mv.xyz; vNormal=normalize(normalMatrix*normal); gl_Position=projectionMatrix*mv; }`,
      fragmentShader: `uniform float uTime; uniform vec3 uColor; uniform float uDim; varying vec3 vNormal; varying vec3 vViewPos; varying vec3 vPos;
        float hash(vec3 p){ p=fract(p*0.3183099+0.1); p*=17.0; return fract(p.x*p.y*p.z*(p.x+p.y+p.z)); }
        float noise(vec3 x){ vec3 i=floor(x); vec3 f=fract(x); f=f*f*(3.0-2.0*f);
          return mix(mix(mix(hash(i),hash(i+vec3(1,0,0)),f.x),mix(hash(i+vec3(0,1,0)),hash(i+vec3(1,1,0)),f.x),f.y),
                     mix(mix(hash(i+vec3(0,0,1)),hash(i+vec3(1,0,1)),f.x),mix(hash(i+vec3(0,1,1)),hash(i+vec3(1,1,1)),f.x),f.y),f.z); }
        void main(){ vec3 N=normalize(vNormal), V=normalize(vViewPos); float mu=clamp(dot(N,V),0.0,1.0);
          float ld=1.0-0.42*(1.0-mu)-0.18*pow(1.0-mu,2.0); float gran=0.88+0.18*noise(vPos*3.8+vec3(uTime*0.18,-uTime*0.12,uTime*0.09));
          float rim=pow(1.0-mu,2.4)*0.25; gl_FragColor=vec4((uColor*ld*gran+uColor*rim)*(1.22*uDim),1.0); }`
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
    D3D.starfieldHi = buildStars(2400); D3D.starfieldLo = buildStars(500); D3D.starfieldLo.visible = false;
    D3D.scene.add(D3D.starfieldHi); D3D.scene.add(D3D.starfieldLo);

    D3D.orbitGroup = new THREE.Group(); D3D.scene.add(D3D.orbitGroup);
    D3D.solarGroup = new THREE.Group(); D3D.solarGroup.visible = false; D3D.scene.add(D3D.solarGroup);

    // Cinematic Backlit Hero Exoplanet Showcase (matches NOVA reference)
    D3D.heroGroup = new THREE.Group();
    D3D.scene.add(D3D.heroGroup);

    const heroTex = makeEarthTexture();
    const heroPlanetMat = new THREE.MeshStandardMaterial({
      map: heroTex, roughness: 0.62, metalness: 0.08, emissive: new THREE.Color(0x06101d), emissiveIntensity: 0.45,
    });
    D3D.heroPlanetMesh = new THREE.Mesh(new THREE.SphereGeometry(5.6, 64, 48), heroPlanetMat);
    D3D.heroPlanetMesh.position.set(4.8, 0.7, 1.8);
    D3D.heroGroup.add(D3D.heroPlanetMesh);

    // Atmospheric Fresnel Crescent Rim Glow
    const atmosMat = new THREE.ShaderMaterial({
      transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.BackSide,
      uniforms: { uGlowColor: { value: new THREE.Color(0xdbeafe) } },
      vertexShader: `varying vec3 vNormal; varying vec3 vView; void main(){ vec4 mv=modelViewMatrix*vec4(position,1.0); vView=-mv.xyz; vNormal=normalize(normalMatrix*normal); gl_Position=projectionMatrix*mv; }`,
      fragmentShader: `uniform vec3 uGlowColor; varying vec3 vNormal; varying vec3 vView; void main(){ float f=pow(0.72-dot(normalize(vNormal),normalize(vView)),3.2); gl_FragColor=vec4(uGlowColor, clamp(f,0.0,0.85)); }`
    });
    const atmosMesh = new THREE.Mesh(new THREE.SphereGeometry(6.05, 48, 36), atmosMat);
    atmosMesh.position.copy(D3D.heroPlanetMesh.position);
    D3D.heroGroup.add(atmosMesh);

    // Sweeping Diagonal Orbit Ring + Foreground Moon + Companion
    const ringPts = [];
    for (let i = 0; i <= 160; i++) {
      const a = (i / 160) * Math.PI * 2;
      ringPts.push(new THREE.Vector3(8.8 * Math.cos(a), 0, 8.8 * Math.sin(a)));
    }
    const heroRing = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints(ringPts),
      new THREE.LineBasicMaterial({ color: 0xe2e8f0, transparent: true, opacity: 0.34 })
    );
    heroRing.position.copy(D3D.heroPlanetMesh.position);
    heroRing.rotation.set(0.55, 0.25, -0.45);
    D3D.heroGroup.add(heroRing);

    const fgMoon = new THREE.Mesh(
      new THREE.SphereGeometry(1.15, 32, 24),
      new THREE.MeshStandardMaterial({ map: makePlanetTexture("terrestrial", 3), roughness: 0.72 })
    );
    fgMoon.position.set(2.8, -3.7, 7.6);
    D3D.heroGroup.add(fgMoon);

    const bgMoon = new THREE.Mesh(
      new THREE.SphereGeometry(0.65, 24, 18),
      new THREE.MeshStandardMaterial({ map: makePlanetTexture("terrestrial", 5), roughness: 0.75 })
    );
    bgMoon.position.set(-1.6, 3.6, 4.0);
    D3D.heroGroup.add(bgMoon);

    const heroBackLight = new THREE.PointLight(0xfffbeb, 6.0, 80, 0.6);
    heroBackLight.position.set(-1.5, 5.2, -5.5);
    D3D.heroGroup.add(heroBackLight);
    D3D.heroShowcase = true;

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

    D3D.starUniforms.uColor.value.set(STAR.star_color_hex || "#fff1c7");
    D3D.coronaInner.material.color.set(STAR.star_color_hex || "#fff1c7");

    // Clear previous orbits, planets, HZ, solar system
    D3D.orbitGroup.clear();
    D3D.solarGroup.clear();
    if (D3D.hzMesh) D3D.scene.remove(D3D.hzMesh);
    D3D.planetEntries = [];
    D3D.clickableMeshes = [D3D.starMesh];
    D3D.autoPins = [];
    D3D.solarLabels = [];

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

      const tex = makePlanetTexture(p.body_type || "terrestrial", idx);
      const mat = p.is_eb_companion ? new THREE.MeshBasicMaterial({ map: tex, color: 0xffb36b }) : new THREE.MeshStandardMaterial({ map: tex, roughness: 0.55, metalness: 0.12 });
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
    D3D.state.selectedPin = null;
    D3D.state.observerMode = false;
    D3D.state.tourActive = false;
    document.getElementById("tour-banner").style.display = "none";
    document.getElementById("lc-dock").classList.remove("visible");
    if (D3D.state.dockVisible) document.getElementById("cmd-dock").classList.remove("hidden");
    document.getElementById("btn-observer").classList.remove("btn-active");
    document.getElementById("btn-hero-observer").classList.remove("btn-active");

    setHeroShowcaseMode(true);
    if (D3D.heroPlanetMesh && PLANETS.length > 0) {
      const p0 = PLANETS[0];
      D3D.heroPlanetMesh.material.map = p0.body_type === "terrestrial" ? makeEarthTexture() : makePlanetTexture(p0.body_type, 0);
      D3D.heroPlanetMesh.material.needsUpdate = true;
    }
    startFlyTo(D3D.HERO_CAM_POS, D3D.HERO_LOOK_AT, false);
    renderDesktopHUD();
    rebuildOverlayNodes();
  }

  function setHeroShowcaseMode(on) {
    D3D.heroShowcase = !!on;
    if (D3D.heroGroup) D3D.heroGroup.visible = D3D.heroShowcase;
    if (D3D.orbitGroup) D3D.orbitGroup.visible = (!D3D.heroShowcase) && D3D.state.showOrbits;
    if (D3D.hzMesh) D3D.hzMesh.visible = (!D3D.heroShowcase) && D3D.state.showHZ;
    if (D3D.starMesh) {
      const pos = D3D.heroShowcase ? new THREE.Vector3(0.4, 4.2, -6.2) : new THREE.Vector3(0, 0, 0);
      D3D.starMesh.position.copy(pos);
      D3D.coronaInner.position.copy(pos);
      D3D.coronaOuter.position.copy(pos);
    }
    const tb = document.getElementById("time-bar");
    if (tb) tb.style.display = D3D.heroShowcase ? "none" : "flex";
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
      document.getElementById("tl-sde").textContent = `SDE ${Number(p.sde).toFixed(1)}`;
      document.getElementById("tl-gates").textContent = flaggedN > 0 ? `5 Physics Gates · ${flaggedN} FLAGGED` : "5 Physics Gates · 5/5 PASS";
      document.getElementById("tl-gate-dot").className = "tl-node" + (flaggedN > 0 ? " warn" : "");
      document.getElementById("tl-score-sub").textContent = `Calibrated AI: ${Number(p.calibrated_score).toFixed(0)}/100 · ${p.verdict}`;
      insp.innerHTML = `<strong>${p.name}</strong> (${p.verdict})<br/>Rp: ${phys.rp_rearth ?? "—"} R⊕ · a: ${phys.a_au ?? "—"} AU · Teq: ${phys.teq_k ?? "—"} K`;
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
    document.getElementById("btn-reset").addEventListener("click", () => { setHeroShowcaseMode(true); startFlyTo(D3D.HERO_CAM_POS, D3D.HERO_LOOK_AT, false); });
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
    if (APP.view !== "desktop" || !D3D.renderer) return;

    if (D3D.state.playing) D3D.state.simDays += dt * D3D.state.speedDaysPerSec;
    if (D3D.state.tourActive && !D3D.state.tourPaused) {
      D3D.state.tourElapsed += dt;
      if (D3D.state.tourElapsed > 5.0) document.getElementById("btn-tour-skip").click();
    }
    if (D3D.heroPlanetMesh && D3D.heroShowcase) D3D.heroPlanetMesh.rotation.y += dt * 0.04;
    D3D.starUniforms.uTime.value += dt;
    D3D.starMesh.rotation.y += dt * 0.08;
    D3D.starfieldHi.rotation.y += dt * 0.004;

    D3D.planetEntries.forEach(ent => {
      const p = ent.data, per = Math.max(Number(p.period_days || 1), 1e-4);
      const ph = ((D3D.state.simDays / per) % 1 + 1) % 1;
      const ang = ph * Math.PI * 2;
      const rOrb = Number(p.scene_orbit_radius || 6);
      const yB = Number(p.impact_parameter || 0) * 2.6 * 0.85 * Math.cos(ang);
      ent.mesh.position.set(rOrb * Math.sin(ang), yB, rOrb * Math.cos(ang));
      if (ent.ebHalo) ent.ebHalo.lookAt(D3D.camera.position);
    });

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
    for (let r = 1; r <= 3; r++) { ctx.strokeStyle = "rgba(255,255,255,0.13)"; ctx.beginPath(); ctx.arc(cx, cy, (maxR * r) / 3, 0, Math.PI * 2); ctx.stroke(); }
    ctx.fillStyle = "#fff1c7"; ctx.beginPath(); ctx.arc(cx, cy, 3.8, 0, Math.PI * 2); ctx.fill();
    const maxS = D3D.planetEntries.reduce((m, e) => Math.max(m, Number(e.data.scene_orbit_radius || 10)), 10);
    D3D.planetEntries.forEach((e, i) => {
      const rr = Math.max(8, (Number(e.data.scene_orbit_radius || 6) / maxS) * maxR);
      const ang = (((D3D.state.simDays / Math.max(Number(e.data.period_days || 1), 1e-4)) % 1 + 1) % 1) * Math.PI * 2;
      ctx.fillStyle = e.data.color_hex || "#38bdf8";
      ctx.beginPath(); ctx.arc(cx + rr * Math.sin(ang), cy + rr * Math.cos(ang), i === D3D.state.focusedIdx ? 3.5 : 2.3, 0, Math.PI * 2); ctx.fill();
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

  // ==================== ANATOMY 5-CHAPTER SIMULATOR ====================
  const ANAT = {
    ch1: { playing: true, phase: 0.0, rp: 0.12, b: 0.15, ld: true },
    ch2: { mode: "kyber", wobble: 1.0, noise: 60, sweep: 0 },
    ch3: { truePeriod: 4.85, trialPeriod: 4.85 },
    ch4: { mode: "planet", t: 0 },
    ch5: { mode: "planet", pulse: 0 },
  };

  function setupAnatomy() {
    // Scrollspy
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
    }, { threshold: 0.45 });
    ["ch1", "ch2", "ch3", "ch4", "ch5"].forEach(id => obs.observe(document.getElementById(id)));

    // Ch1 controls
    document.getElementById("ch1-play").addEventListener("click", e => {
      ANAT.ch1.playing = !ANAT.ch1.playing;
      e.target.textContent = ANAT.ch1.playing ? "⏸ Pause" : "▶ Play";
    });
    document.querySelectorAll("[data-ch1-size]").forEach(b => b.addEventListener("click", () => {
      ANAT.ch1.rp = Number(b.dataset.ch1Size);
      document.getElementById("ch1-rp").value = Math.round(ANAT.ch1.rp * 100);
      document.getElementById("ch1-rp-val").textContent = ANAT.ch1.rp.toFixed(2);
    }));
    document.getElementById("ch1-pos").addEventListener("input", e => {
      ANAT.ch1.playing = false; document.getElementById("ch1-play").textContent = "▶ Play";
      ANAT.ch1.phase = Number(e.target.value) / 1000;
      document.getElementById("ch1-pos-val").textContent = ANAT.ch1.phase.toFixed(2);
    });
    document.getElementById("ch1-rp").addEventListener("input", e => {
      ANAT.ch1.rp = Number(e.target.value) / 100;
      document.getElementById("ch1-rp-val").textContent = ANAT.ch1.rp.toFixed(2);
    });
    document.getElementById("ch1-b").addEventListener("input", e => {
      ANAT.ch1.b = Number(e.target.value) / 100;
      document.getElementById("ch1-b-val").textContent = ANAT.ch1.b.toFixed(2);
    });
    document.getElementById("ch1-ld").addEventListener("change", e => { ANAT.ch1.ld = e.target.checked; });

    // Ch2 controls
    document.querySelectorAll("[data-ch2-mode]").forEach(b => b.addEventListener("click", () => {
      ANAT.ch2.mode = b.dataset.ch2Mode;
      document.querySelectorAll("[data-ch2-mode]").forEach(x => x.classList.toggle("active", x === b));
    }));
    document.getElementById("ch2-wobble").addEventListener("input", e => {
      ANAT.ch2.wobble = Number(e.target.value) / 100;
      document.getElementById("ch2-wobble-val").textContent = ANAT.ch2.wobble.toFixed(1) + "×";
    });
    document.getElementById("ch2-noise").addEventListener("input", e => {
      ANAT.ch2.noise = Number(e.target.value);
      document.getElementById("ch2-noise-val").textContent = ANAT.ch2.noise + " ppm";
    });

    // Ch3 controls
    document.getElementById("ch3-period").addEventListener("input", e => {
      ANAT.ch3.trialPeriod = Number(e.target.value) / 100;
      document.getElementById("ch3-per-val").textContent = ANAT.ch3.trialPeriod.toFixed(3) + " d";
    });
    document.getElementById("ch3-snap").addEventListener("click", () => {
      ANAT.ch3.trialPeriod = ANAT.ch3.truePeriod;
      document.getElementById("ch3-period").value = 485;
      document.getElementById("ch3-per-val").textContent = "4.850 d";
    });

    // Ch4 controls
    const updateCh4Gates = () => {
      const m = ANAT.ch4.mode;
      const g = [
        { lbl: "[HARD] Odd/Even", cls: m === "oddeven" ? "hard" : "" },
        { lbl: "[HARD] Secondary Eclipse", cls: m === "secondary" ? "hard" : "" },
        { lbl: "[HARD] Duration", cls: "" },
        { lbl: "[SOFT] V-Shape", cls: m === "vshape" ? "soft" : "" },
        { lbl: "[SOFT] Alias", cls: "" },
      ];
      document.getElementById("ch4-gates").innerHTML = g.map(x => `<span class="gate-chip ${x.cls}">${x.lbl}</span>`).join("");
      const vtxt = m === "planet" ? "Verdict: PLANET CANDIDATE (All 5 physics gates passed)"
        : (m === "vshape" ? "Verdict: NEEDS REVIEW (Grazing V-shape detected)"
        : "Verdict: LIKELY FALSE POSITIVE (Hard astrophysical impostor flag)");
      document.getElementById("ch4-verdict-box").innerHTML = `<strong>${vtxt}</strong>`;
    };
    document.querySelectorAll("[data-ch4-mode]").forEach(b => b.addEventListener("click", () => {
      ANAT.ch4.mode = b.dataset.ch4Mode;
      document.querySelectorAll("[data-ch4-mode]").forEach(x => x.classList.toggle("active", x === b));
      updateCh4Gates();
    }));
    updateCh4Gates();

    // Ch5 controls
    const updateCh5Shap = () => {
      const isP = ANAT.ch5.mode === "planet";
      const rows = isP
        ? [["cnn_prob", "+1.84", 92, "#10b981"], ["flat_bottom", "+1.12", 62, "#10b981"], ["secondary_sigma", "+0.68", 40, "#10b981"], ["odd_even_sigma", "+0.54", 32, "#10b981"]]
        : [["secondary_sigma", "-2.40", 96, "#ef4444"], ["cnn_prob", "-1.62", 72, "#ef4444"], ["flat_bottom", "-0.94", 46, "#f59e0b"], ["odd_even_sigma", "-0.45", 24, "#ef4444"]];
      document.getElementById("ch5-shap-bars").innerHTML = rows.map(([k, v, w, col]) => `
        <div style="font-size:11.5px;display:flex;align-items:center;gap:8px;">
          <span style="width:120px;font-family:var(--font-mono);color:#cbd5e1;">${k}</span>
          <div style="flex:1;height:8px;background:rgba(255,255,255,0.08);border-radius:999px;overflow:hidden;">
            <div style="width:${w}%;height:100%;background:${col};"></div>
          </div>
          <span style="width:48px;text-align:right;font-family:var(--font-mono);color:${col};">${v}</span>
        </div>
      `).join("");
    };
    document.querySelectorAll("[data-ch5-mode]").forEach(b => b.addEventListener("click", () => {
      ANAT.ch5.mode = b.dataset.ch5Mode;
      document.querySelectorAll("[data-ch5-mode]").forEach(x => x.classList.toggle("active", x === b));
      updateCh5Shap();
    }));
    updateCh5Shap();

    // Direct Bridge Buttons -> Analysis Workspace
    document.getElementById("bridge-ch1").addEventListener("click", () => jumpToAnalysis("workbench", "Kepler-10"));
    document.getElementById("bridge-ch2").addEventListener("click", () => jumpToAnalysis("workbench"));
    document.getElementById("bridge-ch3").addEventListener("click", () => jumpToAnalysis("workbench", "Kepler-90"));
    document.getElementById("bridge-ch4").addEventListener("click", () => jumpToAnalysis("workbench", "EB-Impostor-1"));
    document.getElementById("cta-open-wb").addEventListener("click", () => jumpToAnalysis("workbench"));
    document.getElementById("cta-open-triage").addEventListener("click", () => jumpToAnalysis("triage"));

    requestAnimationFrame(animateAnatomy);
  }

  function circleOverlapFrac(d, rp) {
    if (d >= 1 + rp) return 0;
    if (d <= 1 - rp) return rp * rp;
    const x = Math.max(0, Math.min(1, (1 + rp - d) / (2 * rp)));
    return rp * rp * (x * x * (3 - 2 * x));
  }

  function animateAnatomy(ts) {
    requestAnimationFrame(animateAnatomy);
    if (APP.view !== "anatomy") return;

    // --- CH1 ---
    if (ANAT.ch1.playing) {
      ANAT.ch1.phase += 0.0018;
      if (ANAT.ch1.phase > 0.12) ANAT.ch1.phase = -0.12;
      document.getElementById("ch1-pos").value = Math.round(ANAT.ch1.phase * 1000);
      document.getElementById("ch1-pos-val").textContent = ANAT.ch1.phase.toFixed(2);
    }
    const c1 = document.getElementById("ch1-canvas"), ctx1 = c1.getContext("2d");
    const W1 = c1.width, H1 = c1.height, sx = W1 * 0.5, sy = 88, sr = 64;
    ctx1.clearRect(0, 0, W1, H1);
    const sg = ctx1.createRadialGradient(sx, sy, 4, sx, sy, sr);
    sg.addColorStop(0, "#fffbeb"); sg.addColorStop(0.65, ANAT.ch1.ld ? "#fbbf24" : "#fde68a"); sg.addColorStop(1, ANAT.ch1.ld ? "#92400e" : "#fbbf24");
    ctx1.fillStyle = sg; ctx1.beginPath(); ctx1.arc(sx, sy, sr, 0, Math.PI * 2); ctx1.fill();

    const pxNorm = ANAT.ch1.phase / 0.08, pyNorm = ANAT.ch1.b;
    const dCenter = Math.hypot(pxNorm, pyNorm);
    const prPx = ANAT.ch1.rp * sr;
    ctx1.fillStyle = "#05070a"; ctx1.beginPath(); ctx1.arc(sx + pxNorm * sr, sy + pyNorm * sr, prPx, 0, Math.PI * 2); ctx1.fill();

    const ldFactor = ANAT.ch1.ld ? (0.72 + 0.36 * Math.sqrt(Math.max(0, 1 - Math.min(1, dCenter * dCenter)))) : 1.0;
    const fluxNow = 1.0 - circleOverlapFrac(dCenter, ANAT.ch1.rp) * ldFactor;
    document.getElementById("ch1-bright").textContent = `Star Brightness: ${(fluxNow * 100).toFixed(2)}%`;

    ctx1.strokeStyle = "#38bdf8"; ctx1.lineWidth = 2.2; ctx1.beginPath();
    for (let i = 0; i <= 140; i++) {
      const ph = -0.12 + (i / 140) * 0.24, dc = Math.hypot(ph / 0.08, ANAT.ch1.b);
      const ldf = ANAT.ch1.ld ? (0.72 + 0.36 * Math.sqrt(Math.max(0, 1 - Math.min(1, dc * dc)))) : 1.0;
      const fl = 1.0 - circleOverlapFrac(dc, ANAT.ch1.rp) * ldf;
      const gx = 36 + (i / 140) * (W1 - 72), gy = 186 + (1 - fl) * 720;
      if (i === 0) ctx1.moveTo(gx, gy); else ctx1.lineTo(gx, gy);
    }
    ctx1.stroke();
    const curGx = 36 + ((ANAT.ch1.phase + 0.12) / 0.24) * (W1 - 72), curGy = 186 + (1 - fluxNow) * 720;
    ctx1.fillStyle = "#fff"; ctx1.beginPath(); ctx1.arc(curGx, curGy, 4.5, 0, Math.PI * 2); ctx1.fill();

    // --- CH2 ---
    ANAT.ch2.sweep = (ANAT.ch2.sweep + 0.008) % 1;
    const c2 = document.getElementById("ch2-canvas"), ctx2 = c2.getContext("2d"), W2 = c2.width, H2 = c2.height;
    ctx2.clearRect(0, 0, W2, H2);
    const m2 = ANAT.ch2.mode;
    const preserved = m2 === "kyber" ? "184.5 ppm (98% kept)" : (m2 === "naive" ? "112.0 ppm (crushed!)" : "Buried in stellar spots");
    document.getElementById("ch2-depth-readout").textContent = `Preserved Depth: ${preserved}`;
    ctx2.strokeStyle = m2 === "kyber" ? "#10b981" : (m2 === "naive" ? "#f59e0b" : "#94a3b8");
    ctx2.lineWidth = 2; ctx2.beginPath();
    for (let i = 0; i <= 160; i++) {
      const u = i / 160;
      const wobble = m2 === "raw" ? Math.sin(u * 12) * 32 * ANAT.ch2.wobble : 0;
      const scat = Math.sin(u * 91) * (ANAT.ch2.noise * 0.12);
      const dip = Math.abs(u - 0.5) < 0.06 ? (m2 === "naive" ? 32 : 58) : 0;
      const y = H2 * 0.45 + wobble + scat + dip;
      if (i === 0) ctx2.moveTo(20 + u * (W2 - 40), y); else ctx2.lineTo(20 + u * (W2 - 40), y);
    }
    ctx2.stroke();
    ctx2.fillStyle = "rgba(56,189,248,0.16)"; ctx2.fillRect(20 + ANAT.ch2.sweep * (W2 - 60), 16, 20, H2 - 32);

    // --- CH3 ---
    const c3 = document.getElementById("ch3-canvas"), ctx3 = c3.getContext("2d"), W3 = c3.width, H3 = c3.height;
    ctx3.clearRect(0, 0, W3, H3);
    const pErr = Math.abs(ANAT.ch3.trialPeriod - ANAT.ch3.truePeriod);
    const sde = 4.2 + 13.5 * Math.exp(-(pErr * pErr) / 0.008);
    document.getElementById("ch3-sde-readout").textContent = `BLS/TLS Peak SDE: ${sde.toFixed(1)}`;
    // Top 30d timeline
    ctx3.strokeStyle = "rgba(148,163,184,0.4)"; ctx3.beginPath(); ctx3.moveTo(24, 52); ctx3.lineTo(W3 - 24, 52); ctx3.stroke();
    for (let t = 2.1; t < 30; t += ANAT.ch3.truePeriod) {
      const x = 24 + (t / 30) * (W3 - 48);
      ctx3.strokeStyle = "#38bdf8"; ctx3.beginPath(); ctx3.moveTo(x, 52); ctx3.lineTo(x, 86); ctx3.stroke();
    }
    // Bottom folded dots
    ctx3.fillStyle = sde > 12 ? "#10b981" : "#f59e0b";
    for (let t = 2.1; t < 30; t += ANAT.ch3.truePeriod) {
      const ph = (((t - 2.1) / ANAT.ch3.trialPeriod) % 1 + 1) % 1;
      const phS = ph > 0.5 ? ph - 1 : ph;
      const x = W3 * 0.5 + phS * (W3 - 80);
      ctx3.beginPath(); ctx3.arc(x, 225, 5, 0, Math.PI * 2); ctx3.fill();
    }
    ctx3.fillStyle = "rgba(255,255,255,0.12)"; ctx3.fillRect(W3 - 150, 120, 120, 12);
    ctx3.fillStyle = sde > 12 ? "#10b981" : "#38bdf8"; ctx3.fillRect(W3 - 150, 120, Math.min(120, (sde / 18) * 120), 12);

    // --- CH4 ---
    ANAT.ch4.t += 0.02;
    const c4 = document.getElementById("ch4-canvas"), ctx4 = c4.getContext("2d"), W4 = c4.width, H4 = c4.height;
    ctx4.clearRect(0, 0, W4, H4);
    const ox = 130, oy = H4 * 0.5, orad = 76;
    ctx4.strokeStyle = "rgba(255,255,255,0.16)"; ctx4.beginPath(); ctx4.arc(ox, oy, orad, 0, Math.PI * 2); ctx4.stroke();
    ctx4.fillStyle = "#fde68a"; ctx4.beginPath(); ctx4.arc(ox, oy, 22, 0, Math.PI * 2); ctx4.fill();
    const bx = ox + orad * Math.cos(ANAT.ch4.t), by = oy + orad * Math.sin(ANAT.ch4.t);
    ctx4.fillStyle = ANAT.ch4.mode === "secondary" ? "#fb923c" : "#38bdf8";
    ctx4.beginPath(); ctx4.arc(bx, by, ANAT.ch4.mode === "secondary" ? 11 : 7, 0, Math.PI * 2); ctx4.fill();

    ctx4.strokeStyle = ANAT.ch4.mode === "planet" ? "#10b981" : "#ef4444"; ctx4.lineWidth = 2.2; ctx4.beginPath();
    for (let i = 0; i <= 140; i++) {
      const u = i / 140, x = 260 + u * (W4 - 285);
      let d = 0;
      if (Math.abs(u - 0.25) < 0.05) d = ANAT.ch4.mode === "vshape" ? 72 * (1 - Math.abs(u - 0.25) / 0.05) : 72;
      if (Math.abs(u - 0.75) < 0.05) {
        if (ANAT.ch4.mode === "secondary") d = 38;
        else if (ANAT.ch4.mode === "oddeven") d = 42;
        else if (ANAT.ch4.mode === "planet") d = 72;
        else d = 72 * (1 - Math.abs(u - 0.75) / 0.05);
      }
      const y = 110 + d;
      if (i === 0) ctx4.moveTo(x, y); else ctx4.lineTo(x, y);
    }
    ctx4.stroke();

    // --- CH5 ---
    ANAT.ch5.pulse = (ANAT.ch5.pulse + 0.03) % (Math.PI * 2);
    const c5 = document.getElementById("ch5-canvas"), ctx5 = c5.getContext("2d"), W5 = c5.width, H5 = c5.height;
    ctx5.clearRect(0, 0, W5, H5);
    const isP5 = ANAT.ch5.mode === "planet";
    for (let i = 0; i < 60; i++) {
      const u = i / 59, x = 28 + u * (W5 - 210);
      const inIng = Math.abs(u - 0.38) < 0.08 || Math.abs(u - 0.62) < 0.08;
      const heat = inIng ? 0.35 + 0.2 * Math.sin(ANAT.ch5.pulse) : 0.05;
      ctx5.fillStyle = isP5 ? `rgba(56,189,248,${heat})` : `rgba(239,68,68,${heat})`;
      ctx5.fillRect(x, 30, 8, H5 - 60);
    }
    ctx5.strokeStyle = "#f8fafc"; ctx5.lineWidth = 2.5; ctx5.beginPath();
    for (let i = 0; i <= 100; i++) {
      const u = i / 100, x = 28 + u * (W5 - 210);
      const dip = Math.abs(u - 0.5) < 0.14 ? (isP5 ? 120 : 120 * (1 - Math.abs(u - 0.5) / 0.14)) : 0;
      const y = 78 + dip;
      if (i === 0) ctx5.moveTo(x, y); else ctx5.lineTo(x, y);
    }
    ctx5.stroke();
    // Gauge circle
    const gx = W5 - 88, gy = H5 * 0.5;
    ctx5.strokeStyle = "rgba(255,255,255,0.12)"; ctx5.lineWidth = 10; ctx5.beginPath(); ctx5.arc(gx, gy, 54, 0, Math.PI * 2); ctx5.stroke();
    ctx5.strokeStyle = isP5 ? "#10b981" : "#ef4444"; ctx5.beginPath();
    ctx5.arc(gx, gy, 54, -Math.PI / 2, -Math.PI / 2 + (isP5 ? 0.98 : 0.04) * Math.PI * 2); ctx5.stroke();
    ctx5.fillStyle = "#fff"; ctx5.font = "bold 22px monospace"; ctx5.textAlign = "center";
    ctx5.fillText(isP5 ? "98" : "4", gx, gy + 8);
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
    ], { ...PLOTLY_BASE, title: "Raw Light Curve + Transit-Safe Trend" }, PLOTLY_CFG);

    renderWorkbenchCleanPlot();
    if (cands[APP.selectedCandIdx]) renderWorkbenchCandidate(cands[APP.selectedCandIdx], star_key);
  }

  function renderWorkbenchCleanPlot() {
    const sd = APP.starResp?.star_data; if (!sd) return;
    const dc = sd.depth_comparison || {};
    if (dc.kyber_depth_ppm > 0) {
      const pct = Math.round(100 * dc.naive_depth_ppm / dc.kyber_depth_ppm);
      document.getElementById("wb-depth-pres").textContent = `KYBER: ${dc.kyber_depth_ppm.toFixed(1)} ppm vs Naive: ${dc.naive_depth_ppm.toFixed(1)} ppm (${pct}% kept)`;
    }
    const traces = [];
    if (APP.detrendMode !== "kyber" && sd.naive_series) {
      traces.push({ x: sd.naive_series.time, y: sd.naive_series.flux, mode: "markers", marker: { size: 3, color: "rgba(244,63,94,0.55)" }, name: "Naive Median" });
    }
    if (APP.detrendMode !== "naive" && sd.clean_series) {
      traces.push({ x: sd.clean_series.time, y: sd.clean_series.flux, mode: "markers", marker: { size: 3, color: "rgba(56,189,248,0.75)" }, name: "KYBER Safe" });
    }
    Plotly.react("plot-wb-clean", traces, { ...PLOTLY_BASE, title: "Detrended Flux Comparison" }, PLOTLY_CFG);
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
    Plotly.react("plot-wb-folded", traces, { ...PLOTLY_BASE, title: `Phase-Folded Transit (P = ${cand.period.toFixed(5)} d)` }, PLOTLY_CFG);

    const vPill = document.getElementById("wb-verdict-pill");
    vPill.textContent = ml.final_verdict;
    vPill.className = "verdict-pill " + (ml.final_verdict === "PLANET CANDIDATE" ? "verdict-planet" : (ml.final_verdict === "LIKELY FALSE POSITIVE" ? "verdict-fp" : "verdict-review"));

    document.getElementById("wb-audit-metrics").innerHTML = `
      <div class="kpi-strip-4">
        <div class="glass-panel kpi-box"><div class="kpi-k">Period</div><div class="kpi-v" style="font-size:16px;">${cand.period.toFixed(5)} d</div></div>
        <div class="glass-panel kpi-box"><div class="kpi-k">Depth (β adj)</div><div class="kpi-v" style="font-size:16px;">${cand.depth_ppm.toFixed(1)}±${cand.depth_ppm_err.toFixed(1)}</div></div>
        <div class="glass-panel kpi-box"><div class="kpi-k">Duration</div><div class="kpi-v" style="font-size:16px;">${cand.duration_hours.toFixed(2)}±${cand.duration_hours_err.toFixed(2)}h</div></div>
        <div class="glass-panel kpi-box"><div class="kpi-k">SNR · SDE</div><div class="kpi-v" style="font-size:16px;">${cand.snr.toFixed(1)} · ${cand.sde.toFixed(1)}</div></div>
      </div>
    `;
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
    }], { ...PLOTLY_BASE, title: "SHAP Feature Drivers", margin: { l: 125, r: 16, t: 36, b: 36 } }, PLOTLY_CFG);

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

  // ==================== PLANET SANDBOX ====================
  async function runSandbox() {
    const area = document.getElementById("sb-results-area");
    area.innerHTML = "Injecting synthetic batman transit & running KYBER live...";
    const body = {
      base_star: document.getElementById("sb-star").value,
      depth_ppm: Number(document.getElementById("sb-depth").value),
      period: Number(document.getElementById("sb-period").value),
      impact_b: Number(document.getElementById("sb-b").value),
    };
    const r = await fetch("/api/sandbox", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const d = await r.json();
    const m = d.matched, inj = d.injected;
    if (!m) { area.innerHTML = "No candidate recovered above SDE 7.5 for this injection."; return; }
    area.innerHTML = `
      <div class="kpi-strip-4">
        <div class="glass-panel kpi-box"><div class="kpi-k">Period (Inj vs Rec)</div><div class="kpi-v" style="font-size:16px;">${inj.period.toFixed(3)} → ${m.period.toFixed(4)} d</div></div>
        <div class="glass-panel kpi-box"><div class="kpi-k">Depth (Inj vs Rec)</div><div class="kpi-v" style="font-size:16px;">${inj.depth_ppm.toFixed(0)} → ${m.depth_ppm.toFixed(0)} ppm</div></div>
        <div class="glass-panel kpi-box"><div class="kpi-k">Impact b</div><div class="kpi-v" style="font-size:16px;">${inj.impact_b.toFixed(2)} → ${m.impact_parameter.toFixed(2)}</div></div>
        <div class="glass-panel kpi-box"><div class="kpi-k">KYBER Verdict</div><div class="kpi-v" style="font-size:15px;">${m.ml.final_verdict} (${m.ml.calibrated_score.toFixed(1)})</div></div>
      </div>
      <div id="plot-sb-folded" style="height:310px;"></div>
    `;
    const f = m.folded || {};
    Plotly.react("plot-sb-folded", [
      { x: f.phase, y: (f.flux || []).map(v => (v - 1) * 1e6), mode: "markers", marker: { size: 3, color: "rgba(148,163,184,0.5)" }, name: "Injected Flux" },
      { x: f.model_phase, y: (f.model_flux || []).map(v => (v - 1) * 1e6), mode: "lines", line: { color: "#f59e0b", width: 2.5 }, name: "batman Fit" },
    ], { ...PLOTLY_BASE, title: "Sandbox Recovered Folded Transit", xaxis: { range: [-0.08, 0.08] } }, PLOTLY_CFG);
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
    ], { ...PLOTLY_BASE, title: "Held-Out KOI Precision-Recall Curve", xaxis: { title: "Recall" }, yaxis: { title: "Precision", range: [0, 1.05] } }, PLOTLY_CFG);

    const cm = koi.confusion_matrix;
    Plotly.react("plot-pr-cm", [{
      type: "heatmap", z: cm, x: ["FP (0)", "Planet (1)"], y: ["FP (0)", "Planet (1)"],
      text: cm.map(r => r.map(String)), texttemplate: "%{text}", showscale: false, colorscale: [[0, "#0f172a"], [1, "#38bdf8"]]
    }], { ...PLOTLY_BASE, title: `KOI Confusion Matrix (n=${koi.meta.n_test})` }, PLOTLY_CFG);

    Plotly.react("plot-pr-inj", [{
      type: "heatmap", z: inj.recovery_matrix, x: inj.periods_days.map(p => `${p}d`), y: inj.depths_ppm.map(d => `${d}ppm`),
      colorscale: [[0, "#7f1d1d"], [1, "#059669"]], showscale: false
    }], { ...PLOTLY_BASE, title: `10×10 Synthetic Injection-Recovery (${(100 * inj.recovery_rate_snr_ge_7_1).toFixed(1)}% at SNR ≥ 7.1)` }, PLOTLY_CFG);

    const uk = uns.kepler, ut = uns.tess, mN = ["PR-AUC", "Precision", "Recall", "F1"];
    Plotly.react("plot-pr-missions", [
      { type: "bar", name: `Unseen Kepler (n=${uk.n_stars})`, x: mN, y: [uk.pr_auc, uk.precision, uk.recall, uk.f1], marker: { color: "#38bdf8" } },
      { type: "bar", name: `Unseen TESS (n=${ut.n_stars})`, x: mN, y: [ut.pr_auc, ut.precision, ut.recall, ut.f1], marker: { color: "#10b981" } },
    ], { ...PLOTLY_BASE, barmode: "group", title: "Unseen Raw Light-Curve Generalization", yaxis: { range: [0, 1.1] } }, PLOTLY_CFG);

    const fpEnts = [...Object.entries(uk.fp_rejection_by_category).map(([k, v]) => [`Kepler: ${k}`, 100 * v.rejection_rate]),
                    ...Object.entries(ut.fp_rejection_by_category).map(([k, v]) => [`TESS: ${k}`, 100 * v.rejection_rate])];
    Plotly.react("plot-pr-fp", [{
      type: "bar", orientation: "h", x: fpEnts.map(x => x[1]), y: fpEnts.map(x => x[0]), marker: { color: "#f59e0b" }
    }], { ...PLOTLY_BASE, title: "Unseen FP Rejection Rate (%)", xaxis: { range: [0, 105] }, margin: { l: 165, r: 16, t: 36, b: 36 } }, PLOTLY_CFG);

    const misses = (uns.per_star_results || []).filter(r => Number(r.label) !== Number(r.star_pred));
    document.getElementById("pr-misses-table").innerHTML = `
      <thead><tr><th>Mission</th><th>Star ID</th><th>Ground Truth</th><th>Period (d)</th><th>Depth (ppm)</th><th>KYBER Verdict</th></tr></thead>
      <tbody>${misses.map(m => `<tr><td>${m.mission}</td><td>${m.target_id}</td><td>${m.label === 1 ? "Confirmed" : m.fp_category}</td><td>${m.known_period.toFixed(3)}</td><td>${m.known_depth_ppm.toFixed(0)}</td><td>${m.best_verdict}</td></tr>`).join("")}</tbody>
    `;
  }

  // ==================== BOOTSTRAP ====================
  async function boot() {
    document.querySelectorAll(".top-navbar .nav-pill").forEach(b => b.addEventListener("click", () => switchView(b.dataset.view)));
    document.querySelectorAll("#analysis-subnav .nav-pill").forEach(b => b.addEventListener("click", () => switchSubView(b.dataset.sub)));
    document.getElementById("btn-news-to-anatomy").addEventListener("click", () => switchView("anatomy"));

    document.getElementById("wb-cand-select").addEventListener("change", e => {
      APP.selectedCandIdx = Number(e.target.value);
      const c = APP.starResp?.star_data?.candidates?.[APP.selectedCandIdx];
      if (c) renderWorkbenchCandidate(c, APP.starKey);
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
      APP.starResp = await r.json(); renderWorkbench(); updateDesktopScene(APP.starResp.orbital_payload);
    });
    document.getElementById("wb-csv-input").addEventListener("change", async e => {
      const f = e.target.files?.[0]; if (!f) return;
      const fd = new FormData(); fd.append("file", f);
      const r = await fetch("/api/upload", { method: "POST", body: fd });
      APP.starResp = await r.json(); APP.starKey = APP.starResp.star_key; renderWorkbench(); updateDesktopScene(APP.starResp.orbital_payload);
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
    document.getElementById("sb-run-btn").addEventListener("click", runSandbox);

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
