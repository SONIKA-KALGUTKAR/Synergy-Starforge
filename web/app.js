/* KYBER Liquid Glass Web Application (Desktop 3D + Anatomy Simulator + Analysis) */
(() => {
  "use strict";

  const APP = {
    view: "desktop",
    subView: "workbench",
    starKey: "Kepler-10",
    starSlug: "kepler-10",
    starChosen: false,
    starList: [],
    starResp: null,
    archiveSnapshot: null,
    selectedCandIdx: 0,
    detrendMode: "overlay",
    triageData: null,
    triageVerdicts: new Set(["PLANET CANDIDATE", "NEEDS REVIEW", "LIKELY FALSE POSITIVE"]),
    benchmarksData: null,
    isRouting: false,
  };

  function applyTheme(theme) {
    const isLight = theme === "light";
    document.documentElement.dataset.theme = isLight ? "light" : "dark";
    const toggle = document.getElementById("theme-toggle");
    if (toggle) {
      const label = isLight ? "Dark" : "Light";
      toggle.setAttribute("aria-label", `Switch to ${isLight ? "dark" : "light"} theme`);
      toggle.title = `Switch to ${isLight ? "dark" : "light"} theme`;
      toggle.querySelector(".theme-toggle-icon").textContent = isLight ? "☾" : "☼";
      toggle.querySelector(".theme-toggle-label").textContent = label;
    }

    if (window.Plotly) {
      const colors = isLight
        ? { font: "#1e293b", grid: "rgba(71,85,105,0.16)", plot: "rgba(248,250,252,0.84)" }
        : { font: "#e2e8f0", grid: "rgba(255,255,255,0.08)", plot: "rgba(10,14,22,0.72)" };
      document.querySelectorAll(".js-plotly-plot").forEach(plot => {
        window.Plotly.relayout(plot, {
          "paper_bgcolor": "rgba(0,0,0,0)",
          "plot_bgcolor": colors.plot,
          "font.color": colors.font,
          "title.font.color": colors.font,
          "xaxis.gridcolor": colors.grid,
          "yaxis.gridcolor": colors.grid,
        });
      });
    }
  }

  function initTheme() {
    let theme = "dark";
    try {
      const savedTheme = window.localStorage.getItem("kyber-theme");
      if (savedTheme === "light" || savedTheme === "dark") theme = savedTheme;
    } catch (err) {
      console.warn("Could not read the saved KYBER theme preference.", err);
    }
    applyTheme(theme);
    document.getElementById("theme-toggle")?.addEventListener("click", () => {
      const nextTheme = document.documentElement.dataset.theme === "light" ? "dark" : "light";
      applyTheme(nextTheme);
      try {
        window.localStorage.setItem("kyber-theme", nextTheme);
      } catch (err) {
        console.warn("Could not save the KYBER theme preference.", err);
      }
    });
  }

  function starKeyToSlug(keyOrMeta) {
    if (!keyOrMeta) return "kepler-10";
    if (typeof keyOrMeta === "object" && keyOrMeta.slug) return keyOrMeta.slug;
    const raw = String(keyOrMeta);
    const hit = (APP.starList || []).find(s => s.key === raw || s.slug === raw.toLowerCase());
    if (hit && hit.slug) return hit.slug;
    return raw.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  }

  function normSearchStr(v) {
    return String(v || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  }

  function resolveStarEntry(queryOrSlug) {
    if (!queryOrSlug) return null;
    const qRaw = String(queryOrSlug).trim().toLowerCase();
    const qSlug = qRaw.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    const qNorm = normSearchStr(queryOrSlug);
    const list = APP.starList || [];
    for (const s of list) {
      if (s.key.toLowerCase() === qRaw || (s.slug && s.slug.toLowerCase() === qSlug)) return s;
      const aliases = s.aliases || [];
      if (aliases.some(a => String(a).toLowerCase() === qRaw || normSearchStr(a) === qNorm)) return s;
    }
    return null;
  }

  function navigateTo(hashStr) {
    const target = hashStr.startsWith("#") ? hashStr : `#${hashStr}`;
    if (window.location.hash === target) {
      handleRouteChange();
    } else {
      window.location.hash = target;
    }
  }

  const PLOTLY_BASE = {
    template: "plotly_dark",
    paper_bgcolor: "rgba(0,0,0,0)",
    plot_bgcolor: "rgba(10,14,22,0.72)",
    font: { family: "Space Grotesk, Inter, sans-serif", color: "#e2e8f0", size: 13 },
    margin: { l: 64, r: 22, t: 44, b: 48 },
    xaxis: { gridcolor: "rgba(255,255,255,0.08)", zerolinecolor: "rgba(255,255,255,0.16)" },
    yaxis: { gridcolor: "rgba(255,255,255,0.08)", zerolinecolor: "rgba(255,255,255,0.16)" },
  };
  const PLOTLY_CFG = { responsive: true, displaylogo: false };
  function plotLayout(titleStr, extra = {}) {
    const isLight = document.documentElement.dataset.theme === "light";
    const colors = isLight
      ? { font: "#1e293b", grid: "rgba(71,85,105,0.16)", plot: "rgba(248,250,252,0.84)" }
      : { font: "#e2e8f0", grid: "rgba(255,255,255,0.08)", plot: "rgba(10,14,22,0.72)" };
    const out = {
      ...PLOTLY_BASE,
      template: isLight ? "plotly_white" : "plotly_dark",
      paper_bgcolor: "rgba(0,0,0,0)",
      plot_bgcolor: colors.plot,
      font: { ...PLOTLY_BASE.font, color: colors.font },
      xaxis: { ...PLOTLY_BASE.xaxis, gridcolor: colors.grid },
      yaxis: { ...PLOTLY_BASE.yaxis, gridcolor: colors.grid },
      ...extra,
    };
    if (titleStr) out.title = { text: titleStr, font: { size: 15, color: colors.font } };
    if (extra.xaxis) out.xaxis = { ...out.xaxis, ...extra.xaxis, ...(typeof extra.xaxis.title === "string" ? { title: { text: extra.xaxis.title, standoff: 12 } } : {}) };
    if (extra.yaxis) out.yaxis = { ...out.yaxis, ...extra.yaxis, ...(typeof extra.yaxis.title === "string" ? { title: { text: extra.yaxis.title, standoff: 10 } } : {}) };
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

  function updateNavbarCrumb(viewName, starLabel = "") {
    const slug = starKeyToSlug(APP.starKey || "Kepler-10");
    const displayStar = starLabel || APP.starKey || "Kepler-10";
    const homeEl = document.getElementById("nav-home");
    const starEl = document.getElementById("nav-star");
    const anatEl = document.getElementById("nav-anatomy");
    const analEl = document.getElementById("nav-analysis");
    if (homeEl) homeEl.classList.toggle("active", viewName === "desktop");
    if (starEl) {
      starEl.classList.toggle("active", viewName === "star");
      starEl.href = APP.starChosen ? `#/star/${slug}` : "#/star";
      starEl.title = APP.starChosen
        ? `Star system overview, table, and archive plots for ${displayStar}`
        : "Select an exoplanet star system to inspect";
    }
    if (anatEl) anatEl.classList.toggle("active", viewName === "anatomy");
    if (analEl) {
      analEl.style.display = APP.starChosen ? "" : "none";
      analEl.classList.toggle("active", viewName === "analysis");
      analEl.href = `#/star/${slug}/analysis`;
      analEl.title = `Scoped Vetting Workbench, Triage, Stress Lab & Model Proof for ${displayStar}`;
    }
    const crumb = document.getElementById("nav-crumb");
    if (crumb) {
      if (viewName === "desktop") crumb.textContent = "Home · 3D & Dispatch";
      else if (viewName === "star") crumb.textContent = `Star · ${displayStar}`;
      else if (viewName === "analysis") crumb.textContent = `Analysis · ${displayStar}`;
      else if (viewName === "anatomy") crumb.textContent = "Anatomy Simulator";
    }
    const fLink = document.getElementById("footer-analysis-link");
    if (fLink) fLink.href = `#/star/${slug}/analysis`;
  }

  async function switchView(viewName) {
    APP.view = viewName;
    document.querySelectorAll(".view-section").forEach(el => el.classList.remove("active"));
    const targetEl = document.getElementById(`view-${viewName}`);
    if (targetEl) targetEl.classList.add("active");
    updateNavbarCrumb(viewName, APP.starResp?.star_data?.label || APP.starKey);
    const navEl = document.querySelector(".top-navbar");
    if (navEl) navEl.classList.remove("nav-hidden");
    if (viewName === "star") {
      mountHero3D("star");
      renderDesktopHUD();
      await ensurePlotly();
      await renderStarPage();
      onDesktopResize();
    }
    if (viewName === "analysis") {
      D3D.heroInView = false;
      D3D.state.tourActive = false;
      await ensurePlotly();
      if (typeof renderAnalysisBanner === "function") renderAnalysisBanner();
      if (typeof seedStressLabStar === "function") seedStressLabStar();
      if (typeof renderArchivePlotsInto === "function" && APP.starResp) renderArchivePlotsInto("an-archive-plots-host", APP.starResp);
      if (APP.subView === "workbench") renderWorkbench();
      if (APP.subView === "triage") ensureTriageLoaded();
      if (APP.subView === "sandbox") ensureStressLabLoaded();
      if (APP.subView === "proof") ensureBenchmarksLoaded();
    }
    if (viewName === "anatomy") {
      D3D.heroInView = false;
      D3D.state.tourActive = false;
      if (window._markAnatAllDirty) window._markAnatAllDirty();
    }
    if (viewName === "desktop") {
      mountHero3D("home");
      renderDesktopHUD();
      onDesktopResize();
    }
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
    const targetKey = optionalStarKey || APP.starKey || "Kepler-10";
    APP.subView = subName || "workbench";
    const slug = starKeyToSlug(targetKey);
    navigateTo(`#/star/${slug}/analysis`);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  async function loadStar(starKey) {
    const resolved = resolveStarEntry(starKey);
    const canonicalKey = resolved ? resolved.key : starKey;
    APP.starKey = canonicalKey;
    APP.starSlug = starKeyToSlug(resolved || canonicalKey);
    const sel = document.getElementById("global-star-select");
    if (sel && Array.from(sel.options).some(o => o.value === canonicalKey)) {
      sel.value = canonicalKey;
    }
    const resp = await fetch(`/api/star/${encodeURIComponent(canonicalKey)}`);
    if (!resp.ok) throw new Error(`Failed loading ${canonicalKey}: ${resp.status}`);
    APP.starResp = await resp.json();
    APP.starKey = APP.starResp.star_key || canonicalKey;
    APP.starSlug = starKeyToSlug(APP.starKey);
    APP.selectedCandIdx = 0;
    APP.triageScopeFull = false;
    updateNavbarCrumb(APP.view, APP.starResp?.star_data?.label || APP.starKey);
    updateDesktopScene(APP.starResp.orbital_payload);
    syncAnatomyToStar();
    if (APP.view === "star" && typeof renderStarPage === "function") {
      await renderStarPage();
    }
    if (APP.view === "analysis") {
      if (typeof renderAnalysisBanner === "function") renderAnalysisBanner();
      if (typeof seedStressLabStar === "function") seedStressLabStar();
      if (typeof renderArchivePlotsInto === "function") renderArchivePlotsInto("an-archive-plots-host", APP.starResp);
      if (APP.subView === "workbench") renderWorkbench();
      if (APP.subView === "triage") ensureTriageLoaded();
      if (APP.subView === "proof") ensureBenchmarksLoaded();
    }
  }

  function renderAnalysisBanner() {
    const banner = document.getElementById("an-star-banner");
    if (!banner || !APP.starResp) return;
    const { star_key, star_meta, star_data, mission_profile } = APP.starResp;
    const label = star_data?.label || star_key;
    const mission = star_meta?.mission || mission_profile?.mission || "Kepler";
    const baseline = Number(star_data?.baseline_days || mission_profile?.baseline_days || 0);
    const nCands = (star_data?.candidates || []).length;
    const kicker = document.getElementById("an-banner-kicker");
    const title = document.getElementById("an-banner-title");
    const backStar = document.getElementById("an-back-star");
    if (kicker) kicker.textContent = `${mission.toUpperCase()} MISSION · ${baseline.toFixed(1)}D BASELINE · ${nCands} SIGNAL${nCands === 1 ? "" : "S"}`;
    if (title) title.textContent = `${label} — Scoped Analysis`;
    if (backStar) {
      backStar.href = `#/star/${starKeyToSlug(star_key)}`;
      backStar.textContent = `← Back to ${label} system page`;
    }
  }

  function showStarPicker() {
    const miss = document.getElementById("star-missing-box");
    const body = document.getElementById("star-page-body");
    if (miss) {
      const allStars = APP.starList || [];
      const nKepler = allStars.filter(s => (s.mission || "Kepler") === "Kepler").length;
      const nTess = allStars.filter(s => s.mission === "TESS").length;
      const nWithSig = allStars.filter(s => (s.signal_count ?? 0) > 0).length;
      const totalSig = allStars.reduce((acc, s) => acc + Number(s.signal_count ?? 0), 0);
      const nCore = allStars.filter(s => s.group === "Core Benchmark").length;
      const nBlind = allStars.filter(s => s.group === "Unseen Blind Pool").length;

      const featured = [
        {
          key: "Kepler-10", slug: "kepler-10",
          tag: "CONFIRMED SUPER-EARTH · KIC 11904151",
          title: "Kepler-10 System",
          desc: "Ultra-short-period rocky world (0.84 d, 176 ppm) plus multi-candidate Kepler photometry.",
          badge: "3 SIGNALS · KEPLER", accent: "#10b981",
          img: "/assets/news/kepler-10b.jpg",
          grad: "radial-gradient(circle at 72% 32%, rgba(251,146,60,0.38), rgba(16,185,129,0.12) 52%, rgba(10,14,22,0.92))",
        },
        {
          key: "Kepler-90", slug: "kepler-90",
          tag: "MULTI-PLANET SYSTEM · KIC 11442793",
          title: "Kepler-90 System",
          desc: "Compact multi-planet architecture uncovered by iterative transit masking.",
          badge: "3 SIGNALS · KEPLER", accent: "#38bdf8",
          img: "/assets/news/kepler-90.jpg",
          grad: "radial-gradient(circle at 68% 36%, rgba(56,189,248,0.38), rgba(99,102,241,0.16) 54%, rgba(10,14,22,0.92))",
        },
        {
          key: "TOI-700", slug: "toi-700",
          tag: "M-DWARF HOST · TIC 150428135",
          title: "TOI-700 System",
          desc: "Cool M-dwarf host observed across TESS cadence (0.42 R☉, 3482 K).",
          badge: "1 SIGNAL · TESS", accent: "#818cf8",
          img: "/assets/news/toi-700.jpg",
          grad: "radial-gradient(circle at 70% 35%, rgba(248,113,113,0.35), rgba(56,189,248,0.14) 54%, rgba(10,14,22,0.92))",
        },
        {
          key: "EB-Impostor-1", slug: "eb-impostor-1",
          tag: "FALSE POSITIVE LAB · KOI K06252.01",
          title: "EB-Impostor-1 Binary",
          desc: "76,738 ppm eclipsing binary flagged by secondary eclipse and V-shape geometry gates.",
          badge: "1 SIGNAL · BINARY FP", accent: "#ef4444",
          img: "/assets/news/eb-impostor.jpg",
          grad: "radial-gradient(circle at 70% 34%, rgba(239,68,68,0.38), rgba(245,158,11,0.14) 54%, rgba(10,14,22,0.92))",
        },
      ];

      let activeFilter = "all";
      const renderTable = (q = "") => {
        const qNorm = normSearchStr(q);
        const rows = allStars.filter(s => {
          if (activeFilter === "kepler" && (s.mission || "Kepler") !== "Kepler") return false;
          if (activeFilter === "tess" && s.mission !== "TESS") return false;
          if (activeFilter === "signals" && (s.signal_count ?? 0) <= 0) return false;
          if (activeFilter === "blind" && !s.is_unseen) return false;
          if (!qNorm) return true;
          const hay = normSearchStr([s.short_label, s.key, s.catalog_id, s.mission, s.group, ...(s.aliases || [])].join(" "));
          return hay.includes(qNorm);
        });
        const tbody = document.getElementById("star-catalog-tbody");
        if (!tbody) return;
        tbody.innerHTML = rows.map(s => {
          const sigN = s.signal_count ?? 0;
          const idTxt = s.kepid ? `KIC ${s.kepid}` : (s.tic_id ? `TIC ${s.tic_id}` : (s.catalog_id || "—"));
          return `<tr style="cursor:pointer;" data-open-slug="${s.slug}">
            <td><strong>${s.key}</strong><div style="font-size:11px;color:#94a3b8;">${s.short_label}</div></td>
            <td><span class="search-mission-badge${s.mission === "TESS" ? " tess" : ""}">${s.mission || "Kepler"}</span></td>
            <td style="font-family:var(--font-mono);font-size:11.5px;">${idTxt}</td>
            <td style="font-size:12px;color:#94a3b8;">${s.group || "Survey"}</td>
            <td><span class="search-sig-badge">${sigN} ${sigN === 1 ? "signal" : "signals"}</span></td>
            <td><a class="btn-pill" href="#/star/${s.slug}" style="text-decoration:none;padding:4px 12px;font-size:11px;">Open System →</a></td>
          </tr>`;
        }).join("") || `<tr><td colspan="6" style="text-align:center;color:#94a3b8;padding:18px;">No stars match this filter.</td></tr>`;
        tbody.querySelectorAll("tr[data-open-slug]").forEach(tr => {
          tr.addEventListener("click", (e) => {
            if (e.target.closest("a")) return;
            navigateTo(`#/star/${tr.dataset.openSlug}`);
          });
        });
      };

      miss.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:flex-end;flex-wrap:wrap;gap:12px;margin-bottom:16px;">
          <div>
            <div class="chapter-k">HOST STAR CATALOG · KEPLER &amp; TESS</div>
            <h1 style="margin:4px 0 6px;font-size:26px;">Exoplanet Host Star Directory</h1>
            <p style="color:var(--text-sec);margin:0;font-size:13px;">Select a featured benchmark or filter the survey archive below to inspect its 3D orbital system, photometry, and vetting dossier.</p>
          </div>
        </div>

        <div class="kpi-strip-4" style="margin-bottom:18px;">
          <div class="glass-panel kpi-box"><div class="kpi-k">Host Stars Cached</div><div class="kpi-v">${allStars.length}</div><div class="kpi-s">Kepler &amp; TESS archive</div></div>
          <div class="glass-panel kpi-box"><div class="kpi-k">Mission Coverage</div><div class="kpi-v">${nKepler} / ${nTess}</div><div class="kpi-s">Kepler / TESS targets</div></div>
          <div class="glass-panel kpi-box"><div class="kpi-k">Detected Signals</div><div class="kpi-v">${totalSig}</div><div class="kpi-s">Across ${nWithSig} star systems</div></div>
          <div class="glass-panel kpi-box"><div class="kpi-k">Benchmark &amp; Blind</div><div class="kpi-v">${nCore} / ${nBlind}</div><div class="kpi-s">Core &amp; unseen validation</div></div>
        </div>

        <div class="news-grid" style="margin-bottom:20px;">
          ${featured.map(f => `
            <div class="glass-panel news-card" style="background:${f.grad};">
              <div>
                <div class="news-media"><img src="${f.img}" alt="${f.title}" loading="lazy" /></div>
                <div class="news-tag">${f.tag}</div>
                <div class="news-title">${f.title}</div>
                <div class="news-desc">${f.desc}</div>
              </div>
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
                <span style="font-size:10px;font-family:var(--font-mono);color:${f.accent};font-weight:700;">${f.badge}</span>
                <a class="btn-pill" href="#/star/${f.slug}" style="text-decoration:none;">Inspect →</a>
              </div>
            </div>
          `).join("")}
        </div>

        <div class="glass-panel" style="padding:14px 16px;">
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;margin-bottom:12px;">
            <div style="display:flex;gap:6px;flex-wrap:wrap;" id="star-cat-filters">
              <button type="button" class="btn-pill active" data-cat-filter="all">All (${allStars.length})</button>
              <button type="button" class="btn-pill" data-cat-filter="kepler">Kepler (${nKepler})</button>
              <button type="button" class="btn-pill" data-cat-filter="tess">TESS (${nTess})</button>
              <button type="button" class="btn-pill" data-cat-filter="signals">With Signals (${nWithSig})</button>
              <button type="button" class="btn-pill" data-cat-filter="blind">Blind Pool (${nBlind})</button>
            </div>
            <input type="search" id="star-picker-filter" class="glass-search" placeholder="Filter by star, KIC, TIC, or KOI..." style="max-width:300px;" />
          </div>
          <div class="table-wrap" style="max-height:420px;overflow-y:auto;">
            <table class="kyber-table">
              <thead>
                <tr><th>Star System</th><th>Mission</th><th>Catalog / ID</th><th>Group</th><th>Signals</th><th>Action</th></tr>
              </thead>
              <tbody id="star-catalog-tbody"></tbody>
            </table>
          </div>
        </div>`;
      miss.style.display = "block";
      renderTable("");
      const inp = document.getElementById("star-picker-filter");
      inp?.addEventListener("input", e => renderTable(e.target.value));
      miss.querySelectorAll("[data-cat-filter]").forEach(btn => {
        btn.addEventListener("click", () => {
          activeFilter = btn.dataset.catFilter;
          miss.querySelectorAll("[data-cat-filter]").forEach(b => b.classList.toggle("active", b === btn));
          renderTable(inp?.value || "");
        });
      });
    }
    if (body) body.style.display = "none";
  }

  function showStarMissingFallback(rawSlug) {
    const miss = document.getElementById("star-missing-box");
    const body = document.getElementById("star-page-body");
    if (miss) {
      const pills = (APP.starList || []).map(s =>
        `<a class="btn-pill" href="#/star/${s.slug}" style="text-decoration:none;">${s.short_label} <span class="search-mission-badge">${s.mission || ""}</span></a>`
      ).join("");
      miss.innerHTML = `
        <h2 style="margin:0 0 8px;">Star “${String(rawSlug).replace(/[<>&"]/g, "")}” is not in the offline cache.</h2>
        <p style="color:var(--text-sec);margin:0 0 14px;">All demo operations run strictly offline from cached Kepler &amp; TESS light curves. Available stars:</p>
        <div style="display:flex;flex-wrap:wrap;gap:8px;margin-bottom:16px;">${pills}</div>
        <a class="btn-pill active" href="#/" style="text-decoration:none;">← Back to Home</a>`;
      miss.style.display = "block";
    }
    if (body) body.style.display = "none";
  }

  async function handleRouteChange() {
    if (APP.isRouting) return;
    APP.isRouting = true;
    try {
      const rawHash = window.location.hash || "#/";
      const clean = rawHash.replace(/^#/, "") || "/";
      const parts = clean.split("/").filter(Boolean);

      if (parts.length === 0 || parts[0] === "home") {
        await switchView("desktop");
        window.scrollTo({ top: 0, behavior: "auto" });
        return;
      }
      if (parts[0] === "anatomy") {
        await switchView("anatomy");
        window.scrollTo({ top: 0, behavior: "auto" });
        return;
      }
      if (parts[0] === "analysis") {
        if (!APP.starChosen) {
          APP.isRouting = false;
          window.location.hash = "#/star";
          return;
        }
        const curSlug = starKeyToSlug(APP.starKey || "Kepler-10");
        APP.isRouting = false;
        window.location.hash = `#/star/${curSlug}/analysis`;
        return;
      }
      if (parts[0] === "star" && !parts[1]) {
        APP.starChosen = false;
        APP.view = "star";
        D3D.heroInView = false;
        D3D.state.tourActive = false;
        document.querySelectorAll(".view-section").forEach(el => el.classList.remove("active"));
        document.getElementById("view-star")?.classList.add("active");
        document.querySelector(".top-navbar")?.classList.remove("nav-hidden");
        showStarPicker();
        updateNavbarCrumb("star", "Select a Star");
        window.scrollTo({ top: 0, behavior: "auto" });
        return;
      }
      if (parts[0] === "star" && parts[1]) {
        const slugArg = decodeURIComponent(parts[1]);
        const isAnalysis = parts[2] === "analysis";
        const match = resolveStarEntry(slugArg);
        if (!match) {
          if (isAnalysis) {
            APP.isRouting = false;
            window.location.hash = `#/star/${encodeURIComponent(slugArg)}`;
            return;
          }
          await switchView("star");
          showStarMissingFallback(slugArg);
          updateNavbarCrumb("star", "Not Found");
          return;
        }
        APP.starChosen = true;
        const miss = document.getElementById("star-missing-box");
        const body = document.getElementById("star-page-body");
        if (miss) miss.style.display = "none";
        if (body) body.style.display = "block";

        if (!APP.starResp || APP.starKey !== match.key) {
          await loadStar(match.key);
        }
        if (isAnalysis) {
          await switchView("analysis");
        } else {
          await switchView("star");
        }
        window.scrollTo({ top: 0, behavior: "auto" });
        return;
      }
      await switchView("desktop");
    } finally {
      APP.isRouting = false;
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

  function disposeObject3D(root) {
    if (!root) return;
    const cachedTextures = new Set(Object.values(PLANET_TEX_CACHE));
    while (root.children && root.children.length > 0) {
      const child = root.children[0];
      if (typeof root.remove === "function") root.remove(child); else root.children.shift();
      if (child.children && child.children.length > 0) disposeObject3D(child);
      if (child.geometry && typeof child.geometry.dispose === "function") {
        child.geometry.dispose();
      }
      if (child.material) {
        const mats = Array.isArray(child.material) ? child.material : [child.material];
        mats.forEach(m => {
          if (!m) return;
          if (m.map && !cachedTextures.has(m.map) && typeof m.map.dispose === "function") {
            m.map.dispose();
          }
          if (typeof m.dispose === "function") m.dispose();
        });
      }
    }
  }

  function mountHero3D(mode) {
    const heroStage = document.getElementById("hero-stage");
    const homeView = document.getElementById("view-desktop");
    const starHost = document.getElementById("star-3d-host");
    if (!heroStage) return;
    if (mode === "star" && starHost) {
      if (heroStage.parentElement !== starHost) starHost.appendChild(heroStage);
      heroStage.classList.add("star-3d-stage");
      D3D.heroInView = true;
    } else if (homeView) {
      if (heroStage.parentElement !== homeView) homeView.prepend(heroStage);
      heroStage.classList.remove("star-3d-stage");
      D3D.heroInView = true;
    }
    onDesktopResize();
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
    D3D.heroInView = (APP.view === "desktop" || APP.view === "star");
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
    if (D3D.coronaInner.material.map) D3D.coronaInner.material.map.dispose();
    D3D.coronaInner.material.map = makeCoronaTexture(sp.cInner, false);
    D3D.coronaInner.material.color.set(sp.cInner);
    D3D.coronaInner.material.needsUpdate = true;
    D3D.coronaInner.scale.set(2.6 * 4.4 * starScale * sp.cScale, 2.6 * 4.4 * starScale * sp.cScale, 1);

    if (D3D.coronaOuter.material.map) D3D.coronaOuter.material.map.dispose();
    D3D.coronaOuter.material.map = makeCoronaTexture(sp.cOuter, true);
    D3D.coronaOuter.material.color.set(sp.cOuter);
    D3D.coronaOuter.material.needsUpdate = true;
    D3D.coronaOuter.scale.set(2.6 * 8.2 * starScale * sp.cScale, 2.6 * 8.2 * starScale * sp.cScale, 1);

    D3D.starfieldHi.rotation.set((seed % 100) * 0.031, (seed % 360) * 0.017, (seed % 47) * 0.021);
    D3D.starfieldLo.rotation.copy(D3D.starfieldHi.rotation);

    // Fully dispose previous orbits, planets, HZ, solar system geometries/materials/textures
    disposeObject3D(D3D.orbitGroup);
    disposeObject3D(D3D.solarGroup);
    if (D3D.hzMesh) {
      D3D.scene.remove(D3D.hzMesh);
      D3D.hzMesh.geometry?.dispose();
      D3D.hzMesh.material?.dispose();
      D3D.hzMesh = null;
    }
    D3D.planetEntries = [];
    D3D.clickableMeshes = [D3D.starMesh];
    D3D.autoPins = [];
    D3D.solarLabels = [];
    D3D.earthRefMesh = null;
    D3D.isBinarySystem = PLANETS.some(p => p.is_eb_companion);
    D3D.orbitGroup.rotation.set(String(STAR.name || "").includes("TOI-700") ? 0.24 : 0.0, 0.0, String(STAR.name || "").includes("TOI-700") ? 0.14 : 0.0);
    D3D.orbitGroup.visible = D3D.state.showOrbits;
    D3D.solarGroup.visible = D3D.state.solarCompare;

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
    const isHomeOverview = APP.view === "desktop";
    const totalStars = Math.max(40, (APP.starList || []).length);

    document.getElementById("hdr-star-title").textContent = isHomeOverview
      ? `KYBER ARCHIVE · ${totalStars} STARS`
      : `${STAR.name} · ${PLANETS.length} Signals`;
    document.getElementById("card1-star").textContent = isHomeOverview
      ? "KEPLER & TESS ARCHIVE"
      : (STAR.name + (STAR.catalog_id ? " · " + STAR.catalog_id : "")).toUpperCase();
    document.getElementById("card1-status").textContent = isHomeOverview
      ? `● READY (${totalStars} STARS)`
      : (PLANETS.length > 0 ? `● READY (${PLANETS.length} SIGNALS)` : "● NO SIGNALS");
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
      document.getElementById("card2-period-tag").textContent = isHomeOverview ? "ALL STARS" : `P ${Number(p.period_days).toFixed(2)} D`;
      document.getElementById("card2-name").textContent = isHomeOverview ? "EXOPLANET CATALOG" : p.name;
      document.getElementById("card2-class").textContent = isHomeOverview
        ? "Kepler & TESS Multi-Mission Archive"
        : `${phys.size_class || ""} · ${phys.rp_rearth ?? "—"} R⊕`;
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
    if (D3D.state.solarCompare && D3D.earthRefMesh) {
      D3D.solarLabels.forEach(sl => {
        const div = document.createElement("div"); div.className = "pin-marker solar"; div.textContent = sl.label;
        layer.appendChild(div);
        D3D.overlayPool.push({ kind: "solar", el: div, getWorld: () => sl.worldPos });
      });
      const ediv = document.createElement("div"); ediv.className = "pin-marker solar"; ediv.textContent = "⊕ Earth Ref (1.0 R⊕)";
      layer.appendChild(ediv);
      D3D.overlayPool.push({ kind: "solar", el: ediv, getWorld: () => D3D.earthRefMesh ? D3D.earthRefMesh.position.clone().add(new THREE.Vector3(0, 0.75, 0)) : new THREE.Vector3(0, 0.75, 0) });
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
    document.getElementById("btn-hero-observer")?.addEventListener("click", activateObserverView);
    document.getElementById("btn-hero-anatomy").addEventListener("click", () => navigateTo("#/anatomy"));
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
    if ((APP.view !== "desktop" && APP.view !== "star") || document.hidden || !D3D.heroInView || !D3D.renderer) return;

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
        const isHomeOverview = APP.view === "desktop";
        const totalStars = Math.max(40, (APP.starList || []).length);
        document.getElementById("callout-name").textContent = isHomeOverview
          ? "EXOPLANET SYSTEM"
          : String(p.name).toUpperCase();
        document.getElementById("callout-sub").textContent = isHomeOverview
          ? `KEPLER & TESS ARCHIVE · ${totalStars} STARS`
          : `PERIOD ${Number(p.period_days).toFixed(2)} D · ${Number(p.depth_ppm).toFixed(0)} PPM`;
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
          ${item.url
            ? `<a class="btn-pill" href="${item.url}" target="_blank" rel="noopener noreferrer" style="text-decoration:none;">Read Story ↗</a>`
            : `<button class="btn-pill" data-news-star="${item.star_key}">Inspect ↗</button>`}
        </div>
      </div>
    `).join("");
    grid.querySelectorAll("[data-news-star]").forEach(btn => {
      btn.addEventListener("click", () => navigateTo(`#/star/${starKeyToSlug(btn.dataset.newsStar)}`));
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

    // Ch8: Formulas & Sources live star values
    const rhoStr = Number(star_meta?.density_g_cm3 || 1.41).toFixed(3);
    const f1 = document.getElementById("ch8-f1");
    if (f1) {
      const live1 = cand
        ? `${displayStar}: δ = ${cand.depth_ppm.toFixed(1)} ppm · ρ★ = ${rhoStr} g/cm³ · a/R★ = ${cand.a_rs.toFixed(2)}`
        : `${displayStar}: 0 signals detected · ρ★ = ${rhoStr} g/cm³ · ${baseline.toFixed(1)} d baseline`;
      f1.innerHTML = `<div class="math-line"><i>δ</i> ≈ <span class="mfrac"><span><i>R</i><sub>p</sub></span><span><i>R</i><sub>★</sub></span></span><sup>2</sup> &nbsp;·&nbsp; ρ<sub>★</sub> ≈ <span class="mfrac"><span>3π</span><span><i>G P</i><sup>2</sup></span></span> <span class="mfrac"><span><i>a</i></span><span><i>R</i><sub>★</sub></span></span><sup>3</sup></div><div class="math-live">${live1}</div>`;
    }
    const f2 = document.getElementById("ch8-f2");
    if (f2) {
      const live2 = cand
        ? `${displayStar} (${teff.toFixed(0)} K · ${mission}): u₁ = ${ANAT.ch2.u1.toFixed(2)}, u₂ = ${ANAT.ch2.u2.toFixed(2)} · T₁₄ = ${cand.duration_hours.toFixed(2)} h`
        : `${displayStar} (${teff.toFixed(0)} K · ${mission}): u₁ = ${ANAT.ch2.u1.toFixed(2)}, u₂ = ${ANAT.ch2.u2.toFixed(2)} · 0 transits`;
      f2.innerHTML = `<div class="math-line"><span class="mfrac"><span><i>I</i>(μ)</span><span><i>I</i>(1)</span></span> = 1 − <i>u</i><sub>1</sub>(1 − μ) − <i>u</i><sub>2</sub>(1 − μ)<sup>2</sup></div><div class="math-live">${live2}</div>`;
    }
    const f3 = document.getElementById("ch8-f3");
    if (f3) {
      const live3 = cand
        ? `${displayStar}: β = ${starBeta.toFixed(2)}× · σ_w ≈ ${swEst} ppm · σ_depth = ±${cand.depth_ppm_err.toFixed(1)} ppm`
        : `${displayStar}: β = ${starBeta.toFixed(2)}× · σ_w ≈ ${swEst} ppm · ${Number(star_data?.n_points || 0).toLocaleString()} cadences`;
      f3.innerHTML = `<div class="math-line">β = <span class="mfrac"><span>σ<sub>obs</sub>(<i>N</i>)</span><span>σ<sub>1</sub> / <span class="msqrt"><span class="msqrt-sym">√</span><span class="msqrt-body"><i>N</i></span></span></span></span> &nbsp;·&nbsp; σ<sub>depth,red</sub> = β · σ<sub>depth,white</sub></div><div class="math-live">${live3}</div>`;
    }
    const f4 = document.getElementById("ch8-f4");
    if (f4) {
      const live4 = cand
        ? `${displayStar}: T₀ = ${cand.t0.toFixed(4)} d · P = ${cand.period.toFixed(5)} d · ${cand.ml.final_verdict} (${cand.ml.calibrated_score.toFixed(0)}/100)`
        : `${displayStar}: No ephemeris · 0/0 candidates · ${mission} (${baseline.toFixed(1)} d)`;
      f4.innerHTML = `<div class="math-line"><i>T</i><sub>c</sub>(<i>E</i>) = <i>T</i><sub>0</sub> + <i>E</i>·<i>P</i> &nbsp;·&nbsp; σ<sub>C</sub>(<i>E</i>) = <span class="msqrt"><span class="msqrt-sym">√</span><span class="msqrt-body">σ<sub><i>T</i>0</sub><sup>2</sup> + (<i>E</i>·σ<sub><i>P</i></sub>)<sup>2</sup></span></span></div><div class="math-live">${live4}</div>`;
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

    // Final CTA Button -> Anatomy Module
    document.getElementById("cta-open-anatomy")?.addEventListener("click", () => {
      navigateTo("#/anatomy");
      window.scrollTo({ top: 0, behavior: "smooth" });
    });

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

    const teff = Number(star_meta.teff_k || 5778).toFixed(0);
    const rStar = Number(star_meta.r_star_solar || 1.0).toFixed(2);
    const rho = Number(star_meta.rho_g_cm3 || 1.41).toFixed(2);
    document.getElementById("wb-star-meta").textContent = `${star_meta.catalog_id || star_key} · ${star_meta.spectral_class || "G-type"} · Teff ${teff} K · ${rStar} R☉ · ρ★ ${rho} g/cm³`;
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
      if (mp.insufficient_evidence) {
        mBanner.style.display = "flex";
        mBanner.innerHTML = `<div><strong style="color:#38bdf8;">Short Baseline Warning:</strong> ${mp.mission || "TESS"} (${mp.baseline_days ?? "—"} d) — ${mp.note || "Multi-sector stitching recommended."}</div><span class="verdict-pill verdict-insuff">INSUFFICIENT EVIDENCE</span>`;
      } else {
        mBanner.style.display = "none";
        mBanner.innerHTML = "";
      }
    }

    const dossier = document.getElementById("wb-star-dossier");
    if (dossier) {
      if (cands.length > 1) {
        dossier.style.display = "flex";
        dossier.innerHTML = cands.map((c, i) => {
          const activeCls = i === APP.selectedCandIdx ? "active" : "";
          const dot = c.ml.final_verdict === "PLANET CANDIDATE" ? "#10b981" : (c.ml.final_verdict === "LIKELY FALSE POSITIVE" ? "#ef4444" : "#f59e0b");
          return `<button class="btn-pill ${activeCls}" data-wb-pill="${i}" style="font-size:13px;padding:7px 14px;"><span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${dot};margin-right:8px;"></span>Signal #${c.candidate_index} · P = ${c.period.toFixed(3)} d</button>`;
        }).join("");
        dossier.querySelectorAll("[data-wb-pill]").forEach(b => b.addEventListener("click", () => {
          APP.selectedCandIdx = Number(b.dataset.wbPill);
          document.getElementById("wb-cand-select").value = String(APP.selectedCandIdx);
          renderWorkbench();
        }));
      } else {
        dossier.style.display = "none";
        dossier.innerHTML = "";
      }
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
      const nb = document.getElementById("wb-narrator-badge");
      const nt = document.getElementById("wb-narrator-text");
      const nm = document.getElementById("wb-narrator-meta");
      if (nb) { nb.textContent = "0 Signals"; nb.className = "verdict-pill"; }
      if (nt) nt.textContent = "No periodic transit candidate above detection threshold to narrate for this star.";
      if (nm) nm.textContent = "";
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
      { x: xs, y: ys, mode: "markers", marker: { size: 3.5, color: "rgba(148,163,184,0.38)" }, name: "Folded Cadences" },
      { x: mxs, y: mys, mode: "lines", line: { color: "#f59e0b", width: 2.5 }, name: "batman Fit" },
    ];
    // Phase-binned curve for high clarity alongside tight y-range
    if (xs.length >= 16) {
      const nBins = 22, step = (2 * hw) / nBins;
      const bx = [], by = [], bErr = [];
      for (let bi = 0; bi < nBins; bi++) {
        const lo = -hw + bi * step, hi = lo + step;
        const vals = [];
        for (let k = 0; k < xs.length; k++) {
          if (xs[k] >= lo && xs[k] < hi) vals.push(ys[k]);
        }
        if (vals.length > 0) {
          const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
          const sd = vals.length > 1 ? Math.sqrt(vals.reduce((a, b) => a + (b - mean) ** 2, 0) / (vals.length - 1)) / Math.sqrt(vals.length) : 0;
          bx.push((lo + hi) * 0.5);
          by.push(mean);
          bErr.push(sd);
        }
      }
      if (bx.length > 2) {
        traces.splice(1, 0, {
          x: bx, y: by, error_y: { type: "data", array: bErr, visible: true, color: "rgba(56,189,248,0.5)", thickness: 1.2 },
          mode: "markers", marker: { size: 7, color: "#38bdf8", line: { width: 1, color: "#0f172a" } }, name: "Binned Mean",
        });
      }
    }

    const coreY = mys.length ? [...ys, ...mys] : ys;
    const rawLo = coreY.length ? Math.min(...coreY) : -400;
    const rawHi = coreY.length ? Math.max(...coreY) : 200;
    const ySpan = Math.max(60, rawHi - rawLo);
    const yLoTight = rawLo - ySpan * 0.16;
    const yHiTight = rawHi + ySpan * 0.14;

    if (document.getElementById("wb-gradcam-chk").checked && ml.gradcam_weights) {
      const g = ml.gradcam_weights, gx = g.map((_, i) => -hw + (i / (g.length - 1)) * 2 * hw);
      const stripLo = yLoTight, stripHi = yLoTight + (yHiTight - yLoTight) * 0.16;
      traces.unshift({ x: gx, y: [stripLo, stripHi], z: [g, g], type: "heatmap", opacity: 0.22, colorscale: "Jet", showscale: false, name: "Grad-CAM Strip" });
    }
    Plotly.react("plot-wb-folded", traces, plotLayout(`Phase-Folded Transit (P = ${cand.period.toFixed(5)} d)`, {
      xaxis: { title: "Orbital Phase" },
      yaxis: { title: "Relative Flux (ppm)", range: [yLoTight, yHiTight] },
    }), PLOTLY_CFG);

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
    const animateClass = APP.animateWorkbenchGates ? " gate-reveal" : "";
    document.getElementById("wb-gates-list").innerHTML = (vet.gates || []).map((g, idx) => `
      <div class="gate-card ${g.flagged ? (g.severity === "HARD" ? "hard" : "soft") : ""}${animateClass}" style="--gate-delay:${idx * 170}ms;">
        <div style="display:flex;justify-content:space-between;font-weight:700;font-size:12px;">
          <span>${g.flagged ? (g.severity === "HARD" ? "🔴" : "🟠") : "🟢"} ${g.name}</span>
          <span>${g.flagged ? "FLAG" : "PASS"} [${g.severity}]</span>
        </div>
        <div style="font-size:11px;color:#cbd5e1;margin-top:2px;">${g.reason}</div>
      </div>
    `).join("");
    APP.animateWorkbenchGates = false;

    const gaugeEl = document.getElementById("plot-wb-gauge");
    const isScoreUnavail = cand.insufficient_evidence || ml.score_unavailable || ml.out_of_domain || ml.calibrated_score === null || ml.calibrated_score === undefined;
    if (isScoreUnavail) {
      if (gaugeEl) {
        try { Plotly.purge(gaugeEl); } catch (_e) {}
        gaugeEl.innerHTML = `
          <div style="height:100%;display:flex;flex-direction:column;justify-content:center;align-items:center;text-align:center;padding:16px;border-radius:14px;border:1px dashed rgba(56,189,248,0.38);background:rgba(56,189,248,0.06);">
            <div class="chapter-k" style="margin-bottom:6px;">CALIBRATED SCORE UNAVAILABLE</div>
            <div style="font-size:15px;font-weight:700;color:#bae6fd;margin-bottom:4px;">Out-of-Domain / Insufficient Baseline</div>
            <p style="margin:0;font-size:12.5px;color:#94a3b8;max-width:340px;">${cand.insufficient_reason || "Score withheld instead of reporting an uncalibrated 0/100 on short single-sector or out-of-domain targets."}</p>
          </div>`;
      }
    } else {
      if (gaugeEl) gaugeEl.innerHTML = "";
      Plotly.react("plot-wb-gauge", [{
        type: "indicator", mode: "gauge+number", value: ml.calibrated_score,
        number: { suffix: "/100", font: { size: 26, color: "#fff" } },
        title: { text: "Calibrated Score", font: { size: 12, color: "#94a3b8" } },
        gauge: { axis: { range: [0, 100] }, bar: { color: ml.final_verdict === "PLANET CANDIDATE" ? "#10b981" : (ml.final_verdict === "LIKELY FALSE POSITIVE" ? "#ef4444" : "#f59e0b") } }
      }], { ...PLOTLY_BASE, margin: { l: 20, r: 20, t: 35, b: 10 } }, PLOTLY_CFG);
    }

    const sh = Object.entries(ml.shap_values || {}).sort((a, b) => Math.abs(a[1]) - Math.abs(b[1]));
    Plotly.react("plot-wb-shap", [{
      type: "bar", orientation: "h", x: sh.map(x => x[1]), y: sh.map(x => x[0]),
      marker: { color: sh.map(x => x[1] >= 0 ? "#10b981" : "#ef4444") },
    }], plotLayout("SHAP Feature Drivers", { margin: { l: 162, r: 16, t: 38, b: 36 } }), PLOTLY_CFG);

    document.getElementById("wb-dl-html").href = `/api/star/${encodeURIComponent(starKey)}/report?cand_idx=${cand.candidate_index}`;
    document.getElementById("wb-dl-json").onclick = () => downloadBlob(JSON.stringify(cand, null, 2), `${starKey}_cand${cand.candidate_index}.json`, "application/json");
    document.getElementById("wb-dl-csv").onclick = () => {
      const hdr = "star,candidate_index,period,depth_ppm,duration_hours,snr,score,verdict\n";
      const row = `${starKey},${cand.candidate_index},${cand.period},${cand.depth_ppm},${cand.duration_hours},${cand.snr},${ml.calibrated_score},${ml.final_verdict}\n`;
      downloadBlob(hdr + row, `${starKey}_cand${cand.candidate_index}.csv`, "text/csv");
    };
    requestWorkbenchNarrator(cand, starKey);
  }

  let narratorSeq = 0;
  async function requestWorkbenchNarrator(cand, starKey) {
    const seq = ++narratorSeq;
    const badge = document.getElementById("wb-narrator-badge");
    const txtEl = document.getElementById("wb-narrator-text");
    const metaEl = document.getElementById("wb-narrator-meta");
    const refreshBtn = document.getElementById("wb-narrator-refresh");
    if (!txtEl) return;

    const gatesMap = {};
    (cand.vetting?.gates || []).forEach(g => { gatesMap[g.gate_id] = g; });
    const reqBody = {
      star_key: starKey,
      candidate_index: cand.candidate_index,
      period: Number(cand.period || 0),
      depth_ppm: Number(cand.depth_ppm || 0),
      duration_hours: Number(cand.duration_hours || 0),
      duration_ratio: Number(gatesMap.duration_anomaly?.metric_value ?? 1.0),
      odd_even_sigma: Number(gatesMap.odd_even?.metric_value ?? cand.odd_even_mismatch ?? 0.0),
      secondary_sigma: Number(gatesMap.secondary_eclipse?.metric_value ?? 0.0),
      pont_beta: Number(cand.beta_red_noise ?? 1.0),
      v_shape_flat_fraction: Number(gatesMap.v_shape?.metric_value ?? 0.5),
      period_alias_score: Number(gatesMap.period_alias?.metric_value ?? 0.0),
      snr: Number(cand.snr || 0),
      snr_red_corrected: Number(cand.snr_red_corrected ?? cand.snr ?? 0),
      sde: Number(cand.sde || 0),
      disposition: cand.insufficient_evidence ? "INSUFFICIENT EVIDENCE" : (cand.ml?.final_verdict || "NEEDS REVIEW"),
      calibrated_score: cand.ml?.calibrated_score != null ? Number(cand.ml.calibrated_score) : null,
    };

    if (badge) { badge.textContent = "Generating..."; badge.className = "verdict-pill verdict-insuff"; }
    txtEl.textContent = "Synthesizing plain-English astrophysics vetting explanation...";
    if (metaEl) metaEl.textContent = "";
    if (refreshBtn) refreshBtn.onclick = () => requestWorkbenchNarrator(cand, starKey);

    try {
      const r = await fetch("/api/explain", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(reqBody),
      });
      if (seq !== narratorSeq) return;
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const d = await r.json();
      const isRemote = d.mode === "remote_lora";
      if (badge) {
        badge.textContent = isRemote ? "Fine-Tuned LoRA Endpoint" : "Offline Physics Fallback";
        badge.className = "verdict-pill " + (isRemote ? "verdict-planet" : "verdict-review");
      }
      txtEl.textContent = d.explanation || "No explanation returned.";
      if (metaEl) metaEl.textContent = `Mode: ${d.mode} · Model: ${d.model}`;
    } catch (err) {
      if (seq !== narratorSeq) return;
      if (badge) { badge.textContent = "Narrator Error"; badge.className = "verdict-pill verdict-fp"; }
      txtEl.textContent = `Could not fetch vetting narrative (${err.message}).`;
    }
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
    const fullRowsAllBatches = APP.triageData.batches?.["Full Cached Survey Batch (40 stars: 5 Core + 35 Unseen)"]?.rows || b.rows || [];
    const hostTokens = getHostTokens(APP.starKey, APP.starResp?.star_meta);
    const matchesCurrentStar = (r) => {
      const sidNorm = String(r.star_id || "").toLowerCase().replace(/[^a-z0-9]/g, "");
      return r.star_id === APP.starKey || hostTokens.has(sidNorm);
    };

    const starLabel = APP.starResp?.star_data?.label || APP.starKey;
    const sourceRows = APP.triageScopeFull ? (b.rows || []) : fullRowsAllBatches.filter(matchesCurrentStar);
    const rows = sourceRows.filter(r => APP.triageVerdicts.has(r.verdict) && r.calibrated_score >= minS);

    const scLbl = document.getElementById("tr-scope-label");
    const scBtn = document.getElementById("tr-toggle-full-btn");
    if (scLbl) {
      scLbl.innerHTML = APP.triageScopeFull
        ? `Showing <strong>Full Survey Queue</strong> (${rows.length} rows matching filters)`
        : `Scoped to <strong>${starLabel}</strong> (${rows.length} signal row${rows.length === 1 ? "" : "s"} in triage cache) — click any row to inspect`;
    }
    if (scBtn) {
      scBtn.textContent = APP.triageScopeFull ? `← Filter to ${starLabel} Only` : "View Full Triage Queue (40 stars) →";
      scBtn.onclick = () => { APP.triageScopeFull = !APP.triageScopeFull; renderTriage(); };
    }

    document.getElementById("tr-kpis").innerHTML = `
      <div class="glass-panel kpi-box"><div class="kpi-k">Stars Scanned</div><div class="kpi-v">${b.n_stars_scanned}</div></div>
      <div class="glass-panel kpi-box"><div class="kpi-k">Rows Shown</div><div class="kpi-v">${rows.length}</div></div>
      <div class="glass-panel kpi-box"><div class="kpi-k">Throughput</div><div class="kpi-v">${b.throughput_stars_per_min} /min</div></div>
      <div class="glass-panel kpi-box"><div class="kpi-k">Planet Candidates</div><div class="kpi-v">${b.n_planet_candidates}</div></div>
      <div class="glass-panel kpi-box"><div class="kpi-k">NASA Agreement %</div><div class="kpi-v">${b.nasa_agreement_pct}%</div><div class="kpi-s">${b.n_agree}/${b.n_resolved} resolved</div></div>
    `;
    const tbody = document.getElementById("tr-tbody");
    tbody.innerHTML = rows.length ? rows.map(r => `
      <tr data-sid="${r.star_id}">
        <td><strong>${r.star_id}</strong></td><td>${r.mission}</td><td>${r.period_days}</td><td>${r.depth_ppm}</td>
        <td>${r.duration_hours}</td><td>${r.size_class}</td><td>${r.snr}</td><td><strong>${r.calibrated_score}</strong></td>
        <td>${r.verdict}</td><td style="max-width:220px;font-size:11px;color:#94a3b8;">${r.top_flag_reason}</td>
        <td>${r.nasa_disposition} (${r.nasa_catalog_id})</td>
        <td><strong>${r.agrees_with_nasa}</strong></td>
        <td><button class="btn-pill" style="padding:2px 8px;font-size:10px;" data-jump-wb="${r.star_id}">Inspect →</button></td>
      </tr>
    `).join("") : `<tr><td colspan="13" style="color:#94a3b8;">No triage queue rows matched ${starLabel} at current filter thresholds. Use "View Full Triage Queue" to browse all 40 stars.</td></tr>`;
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
  function seedStressLabStar() {
    const sel = document.getElementById("sb-star");
    if (!sel) return;
    const key = APP.starKey || "Kepler-10";
    const label = APP.starResp?.star_data?.label || key;
    const existingOpt = Array.from(sel.options).find(o => o.value === key);
    if (!existingOpt) {
      const opt = document.createElement("option");
      opt.value = key;
      opt.textContent = `${label} (${APP.starResp?.star_meta?.mission || "Selected Target"})`;
      sel.insertBefore(opt, (sel.children && sel.children[1]) || null);
    }
    sel.value = key;
  }

  async function ensureStressLabLoaded() {
    seedStressLabStar();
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
    const splitBanner = document.getElementById("pr-star-split-banner");
    if (splitBanner) {
      const hostTokens = getHostTokens(APP.starKey, APP.starResp?.star_meta);
      const unseenRec = (uns.per_star_results || []).find(r => r.target_id === APP.starKey || hostTokens.has(String(r.target_id || "").toLowerCase().replace(/[^a-z0-9]/g, "")));
      const starLabel = APP.starResp?.star_data?.label || APP.starKey;
      if (unseenRec) {
        splitBanner.innerHTML = `<span class="verdict-pill verdict-planet" style="margin-right:10px;">UNSEEN VALIDATION STAR</span> <strong>${starLabel}</strong> (${unseenRec.mission}) was held completely out of model training and threshold tuning (Ground Truth: <strong>${unseenRec.label === 1 ? "Confirmed Planet" : unseenRec.fp_category}</strong> · Best KYBER Verdict: <strong>${unseenRec.best_verdict}</strong>).`;
      } else {
        splitBanner.innerHTML = `<span class="verdict-pill verdict-review" style="margin-right:10px;">CORE SHOWCASE BENCHMARK</span> <strong>${starLabel}</strong> is a curated showcase reference target from NASA Kepler/TESS light curves (separate from the 35-star unseen evaluation cohort below).`;
      }
    }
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

  // ==================== LEVEL 2: STAR PAGE RENDERER ====================
  const STAR_TABLE_COLS = [
    { key: "name", label: "Planet / Signal", num: false },
    { key: "period", label: "Period (d)", num: true },
    { key: "depth_ppm", label: "Depth (ppm)", num: true },
    { key: "duration_hours", label: "Duration (h)", num: true },
    { key: "rp_rearth", label: "Radius (R⊕)", num: true },
    { key: "size_class", label: "Size Class", num: false },
    { key: "teq_k", label: "Teq (K · A_B=0.3)", num: true },
    { key: "insolation", label: "Insolation (S⊕)", num: true },
    { key: "hz", label: "HZ", num: false },
    { key: "snr", label: "SNR", num: true },
    { key: "confidence", label: "Confidence", num: true },
    { key: "verdict", label: "KYBER Verdict", num: false },
    { key: "matches_nasa", label: "Matches NASA", num: false },
  ];
  const STAR_TABLE_STATE = {
    filterText: "",
    sortCol: "period",
    sortAsc: true,
    visibleCols: new Set(STAR_TABLE_COLS.map(c => c.key)),
  };

  let archiveSnapPromise = null;
  async function ensureArchiveSnapshot() {
    if (APP.archiveSnapshot !== null) return APP.archiveSnapshot;
    if (archiveSnapPromise) return archiveSnapPromise;
    archiveSnapPromise = (async () => {
      try {
        const res = await fetch("/public/data/archive_snapshot.json", { cache: "no-store" });
        if (!res.ok) { APP.archiveSnapshot = { missing: true }; return APP.archiveSnapshot; }
        APP.archiveSnapshot = await res.json();
      } catch (_err) {
        APP.archiveSnapshot = { missing: true };
      }
      return APP.archiveSnapshot;
    })();
    return archiveSnapPromise;
  }

  function fmtVal(val, suffix = "", digits = 2) {
    if (val === null || val === undefined || val === "" || Number.isNaN(Number(val))) return "n/a";
    const num = Number(val);
    return `${num.toFixed(digits)}${suffix}`;
  }

  function getHostTokens(starKey, starMeta) {
    const entry = (APP.starList || []).find(s => s.key === starKey);
    const aliases = entry?.aliases || [];
    const tokens = [starKey, starMeta?.name, starMeta?.catalog_id, ...aliases]
      .filter(Boolean)
      .map(x => String(x).toLowerCase().replace(/[^a-z0-9]/g, ""));
    return new Set(tokens);
  }

  function resolvePlanetSignalName(starKey, starMeta, cand, idx, snap) {
    if (cand.planet_name && /\s[b-z]$/i.test(String(cand.planet_name))) return cand.planet_name;
    if (snap && !snap.missing && Array.isArray(snap.confirmed)) {
      const candidatesHost = getHostTokens(starKey, starMeta);
      const pCand = Number(cand.period || 0);
      if (pCand > 0) {
        for (const row of snap.confirmed) {
          const hNorm = String(row.hostname || "").toLowerCase().replace(/[^a-z0-9]/g, "");
          if (candidatesHost.has(hNorm) && Number(row.pl_orbper) > 0) {
            const relDiff = Math.abs(Number(row.pl_orbper) - pCand) / pCand;
            if (relDiff < 0.025 && row.pl_name) return row.pl_name;
          }
        }
      }
    }
    return `Signal ${idx + 1}`;
  }

  function formatConfidenceCap(cand) {
    const ml = cand.ml || {};
    if (cand.insufficient_evidence || ml.score_unavailable || ml.calibrated_score === null || ml.calibrated_score === undefined) {
      return { text: "n/a", num: -1 };
    }
    const sc = Number(ml.calibrated_score);
    if (Number.isNaN(sc)) return { text: "n/a", num: -1 };
    if (sc >= 99.0) return { text: ">99%", num: sc };
    return { text: `${sc.toFixed(1)}%`, num: sc };
  }

  function buildStarPlanetRows(starKey, starMeta, cands, snap) {
    return cands.map((c, idx) => {
      const phys = c.physical || {};
      const ml = c.ml || {};
      const vet = c.vetting || {};
      const name = resolvePlanetSignalName(starKey, starMeta, c, idx, snap);
      const conf = formatConfidenceCap(c);
      const hzTxt = String(phys.hz_status || "").toLowerCase().includes("inside") ? "Yes" : "No";
      const disp = c.nasa_disposition || "n/a";
      let agreesTxt = "—";
      if (c.agrees_with_nasa === true) agreesTxt = `✓ ${disp}`;
      else if (c.agrees_with_nasa === false) agreesTxt = `✗ ${disp}`;
      else if (disp && disp !== "n/a") agreesTxt = `— ${disp}`;
      const displayVerdict = c.insufficient_evidence ? "INSUFFICIENT EVIDENCE" : (ml.final_verdict || "n/a");
      return {
        idx,
        cand: c,
        phys,
        vet,
        ml,
        name,
        period: Number(c.period || 0),
        periodStr: Number(c.period || 0).toFixed(4),
        depth_ppm: Number(c.depth_ppm || 0),
        depthStr: Number(c.depth_ppm || 0).toFixed(1),
        duration_hours: Number(c.duration_hours || 0),
        durStr: Number(c.duration_hours || 0).toFixed(2),
        rp_rearth: phys.rp_rearth != null ? Number(phys.rp_rearth) : -1,
        rpStr: phys.rp_rearth != null ? Number(phys.rp_rearth).toFixed(2) : "n/a",
        size_class: phys.size_class || "n/a",
        teq_k: phys.teq_k != null ? Number(phys.teq_k) : -1,
        teqStr: phys.teq_k != null ? `${Number(phys.teq_k).toFixed(0)} K` : "n/a",
        insolation: phys.insolation_earth != null ? Number(phys.insolation_earth) : -1,
        insolStr: phys.insolation_earth != null ? Number(phys.insolation_earth).toFixed(2) : "n/a",
        hz: hzTxt,
        snr: Number(c.snr || 0),
        snrStr: Number(c.snr || 0).toFixed(1),
        confidence: conf.num,
        confStr: conf.text,
        verdict: displayVerdict,
        matches_nasa: agreesTxt,
      };
    });
  }

  function renderStarOverviewTable(rows) {
    const tableWrap = document.getElementById("sp-icet-table-wrap");
    if (!tableWrap) return;
    const visCols = STAR_TABLE_COLS.filter(c => STAR_TABLE_STATE.visibleCols.has(c.key));
    const q = STAR_TABLE_STATE.filterText.trim().toLowerCase();

    const filtered = rows.filter(r => {
      if (!q) return true;
      return [r.name, r.size_class, r.verdict, r.matches_nasa, r.hz, r.periodStr, r.rpStr].some(v =>
        String(v).toLowerCase().includes(q)
      );
    });

    const sortKey = STAR_TABLE_STATE.sortCol;
    const asc = STAR_TABLE_STATE.sortAsc ? 1 : -1;
    filtered.sort((a, b) => {
      const av = a[sortKey], bv = b[sortKey];
      if (typeof av === "number" && typeof bv === "number") return (av - bv) * asc;
      return String(av).localeCompare(String(bv)) * asc;
    });

    const cellText = (r, key) => {
      switch (key) {
        case "name": return `<strong>${r.name}</strong>`;
        case "period": return r.periodStr;
        case "depth_ppm": return r.depthStr;
        case "duration_hours": return r.durStr;
        case "rp_rearth": return r.rpStr;
        case "size_class": return r.size_class;
        case "teq_k": return r.teqStr;
        case "insolation": return r.insolStr;
        case "hz": return r.hz;
        case "snr": return r.snrStr;
        case "confidence": return r.confStr;
        case "verdict": {
          const cls = r.verdict === "PLANET CANDIDATE" ? "verdict-planet"
            : (r.verdict === "LIKELY FALSE POSITIVE" ? "verdict-fp"
              : (r.verdict === "INSUFFICIENT EVIDENCE" ? "verdict-insuff" : "verdict-review"));
          return `<span class="verdict-pill ${cls}" style="padding:3px 10px;font-size:12px;">${r.verdict}</span>`;
        }
        case "matches_nasa": return r.matches_nasa;
        default: return "n/a";
      }
    };

    const hdrs = visCols.map(c => {
      const arrow = STAR_TABLE_STATE.sortCol === c.key ? (STAR_TABLE_STATE.sortAsc ? " ▲" : " ▼") : "";
      return `<th data-icet-sort="${c.key}">${c.label}${arrow}</th>`;
    }).join("");

    const bodyRows = filtered.length
      ? filtered.map(r => `<tr>${visCols.map(c => `<td>${cellText(r, c.key)}</td>`).join("")}</tr>`).join("")
      : `<tr><td colspan="${Math.max(1, visCols.length)}" style="color:#94a3b8;">No matching signals for filter "${STAR_TABLE_STATE.filterText}".</td></tr>`;

    tableWrap.innerHTML = `<table class="icet-table"><thead><tr>${hdrs}</tr></thead><tbody>${bodyRows}</tbody></table>`;
    tableWrap.querySelectorAll("[data-icet-sort]").forEach(th => {
      th.addEventListener("click", () => {
        const k = th.dataset.icetSort;
        if (STAR_TABLE_STATE.sortCol === k) STAR_TABLE_STATE.sortAsc = !STAR_TABLE_STATE.sortAsc;
        else { STAR_TABLE_STATE.sortCol = k; STAR_TABLE_STATE.sortAsc = true; }
        renderStarOverviewTable(rows);
      });
    });
    return filtered;
  }

  async function renderStarPage() {
    if (!APP.starResp) return;
    const snap = await ensureArchiveSnapshot();
    const { star_key, star_meta, star_data, mission_profile } = APP.starResp;
    const slug = starKeyToSlug(star_key);
    const displayStar = star_data?.label || star_key;
    const cands = star_data?.candidates || [];
    const mp = mission_profile || {};

    const titleEl = document.getElementById("sp-title");
    const kickEl = document.getElementById("sp-meta-kicker");
    const topCta = document.getElementById("sp-top-analysis-cta");
    const botCta = document.getElementById("sp-bottom-analysis-cta");
    const ctaHead = document.getElementById("sp-cta-heading");
    if (titleEl) titleEl.textContent = displayStar;
    if (kickEl) kickEl.textContent = `${star_meta?.mission || mp.mission || "Kepler"} · ${star_meta?.catalog_id || star_key} · ${cands.length} Signal${cands.length === 1 ? "" : "s"}`;
    if (topCta) { topCta.href = `#/star/${slug}/analysis`; topCta.textContent = `Check the analysis of ${displayStar} →`; }
    if (botCta) { botCta.href = `#/star/${slug}/analysis`; botCta.textContent = `Check the analysis of ${displayStar} →`; }
    if (ctaHead) ctaHead.textContent = `Open full Vetting Workbench, Triage & Stress Lab for ${displayStar}`;

    const ovHost = document.getElementById("star-overview-host");
    if (!ovHost) return;

    const catIds = [
      star_meta?.catalog_id,
      star_meta?.kepid ? `KIC ${star_meta.kepid}` : null,
      star_meta?.tic_id ? `TIC ${star_meta.tic_id}` : null,
    ].filter((v, i, a) => v && a.indexOf(v) === i).join(" · ") || "n/a";

    const missionStr = star_meta?.mission || mp.mission || "n/a";
    const spClass = star_meta?.spectral_class || "n/a";
    const teffStr = star_meta?.teff_k != null ? `${Number(star_meta.teff_k).toFixed(0)} K` : "n/a";
    const radStr = (star_meta?.radius_solar ?? star_meta?.r_star_solar) != null ? `${Number(star_meta.radius_solar ?? star_meta.r_star_solar).toFixed(3)} R☉` : "n/a";
    const massStr = star_meta?.mass_solar != null ? `${Number(star_meta.mass_solar).toFixed(3)} M☉` : "n/a";
    const rhoVal = star_meta?.density_g_cm3 ?? star_meta?.rho_g_cm3;
    const rhoStr = rhoVal != null ? `${Number(rhoVal).toFixed(2)} g/cm³` : "n/a";
    const lumStr = star_meta?.luminosity_solar != null ? `${Number(star_meta.luminosity_solar).toFixed(3)} L☉` : "n/a";
    const distStr = star_meta?.distance_pc != null ? `${Number(star_meta.distance_pc).toFixed(1)} pc` : "n/a";
    const baseStr = star_data?.time_span_days != null ? `${Number(star_data.time_span_days).toFixed(1)} d` : "n/a";

    const rows = buildStarPlanetRows(star_key, star_meta, cands, snap);

    const accHtml = rows.length ? rows.map((r, ri) => {
      const c = r.cand, p = r.phys, vet = r.vet;
      const gates = vet.gates || [];
      const gatesHtml = gates.map(g => {
        const cls = g.flagged ? (g.severity === "HARD" ? "hard" : "soft") : "";
        const icon = g.flagged ? (g.severity === "HARD" ? "🔴" : "🟠") : "🟢";
        return `<div class="gate-card ${cls}" style="font-size:16px;">
          <div style="display:flex;justify-content:space-between;font-weight:700;">
            <span>${icon} ${g.name}</span>
            <span>${g.flagged ? "FLAGGED" : "PASS"} [${g.severity}]</span>
          </div>
          <p style="margin:6px 0 0;color:#cbd5e1;font-size:16px;">${g.reason}</p>
        </div>`;
      }).join("");
      const bulletsHtml = (c.evidence_bullets || []).map(b => `<li>${b}</li>`).join("");
      return `
        <details class="planet-acc"${ri === 0 ? " open" : ""}>
          <summary>
            <span>${r.name} &nbsp;<span style="color:#94a3b8;font-weight:500;">P = ${r.periodStr} d · ${r.rpStr} R⊕</span></span>
            <span style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;">
              <span class="verdict-pill ${r.verdict === "PLANET CANDIDATE" ? "verdict-planet" : (r.verdict === "LIKELY FALSE POSITIVE" ? "verdict-fp" : (r.verdict === "INSUFFICIENT EVIDENCE" ? "verdict-insuff" : "verdict-review"))}">${r.verdict}</span>
              <span style="font-size:13px;font-family:var(--font-mono);color:#cbd5e1;">NASA: ${r.matches_nasa}</span>
            </span>
          </summary>
          <div class="planet-acc-body">
            <div class="acc-param-grid">
              <div class="ov-param"><div class="ov-lbl">Orbital Period</div><div class="ov-val">${Number(c.period).toFixed(5)} ± ${Number(c.period_err || 0.0001).toFixed(5)} d</div></div>
              <div class="ov-param"><div class="ov-lbl">Transit Depth (β-adj)</div><div class="ov-val">${Number(c.depth_ppm).toFixed(1)} ± ${Number(c.depth_ppm_err || 0).toFixed(1)} ppm</div></div>
              <div class="ov-param"><div class="ov-lbl">Transit Duration T14</div><div class="ov-val">${Number(c.duration_hours).toFixed(2)} ± ${Number(c.duration_hours_err || 0).toFixed(2)} h</div></div>
              <div class="ov-param"><div class="ov-lbl">Radius &amp; Semi-major a</div><div class="ov-val">${r.rpStr} R⊕ · ${fmtVal(p.a_au, " AU", 3)}</div></div>
              <div class="ov-param"><div class="ov-lbl">Impact Parameter b</div><div class="ov-val">${fmtVal(c.impact_parameter, "", 2)}</div></div>
              <div class="ov-param"><div class="ov-lbl">Equil. Temp (A_B = 0.3)</div><div class="ov-val">${r.teqStr}</div><div class="ov-sub">${p.hz_status || ""}</div></div>
              <div class="ov-param"><div class="ov-lbl">Pont β &amp; SNR</div><div class="ov-val">${fmtVal(c.beta_red_noise, "×", 2)} · SNR ${r.snrStr}</div></div>
              <div class="ov-param"><div class="ov-lbl">Odd / Even Depth</div><div class="ov-val">${fmtVal(c.depth_odd_ppm, "", 0)} vs ${fmtVal(c.depth_even_ppm, " ppm", 0)}</div><div class="ov-sub">${fmtVal(c.odd_even_mismatch, "σ", 2)} mismatch</div></div>
            </div>
            <div style="margin-bottom:12px;">
              <div class="ov-lbl" style="margin-bottom:6px;">5 Physics Vetting Gates</div>
              ${gatesHtml || `<p style="color:#94a3b8;">No physics gate breakdown attached to this signal.</p>`}
            </div>
          </div>
        </details>`;
    }).join("") : `<p style="color:#94a3b8;margin-top:12px;">0 periodic transit candidates detected for ${displayStar}.</p>`;

    ovHost.innerHTML = `
      <div class="glass-panel ov-card">
        <div class="ov-header-row">
          <div>
            <div class="chapter-k">HOST STAR PARAMETERS</div>
            <h2 style="margin:4px 0 0;font-size:24px;">${displayStar}</h2>
          </div>
          <span class="verdict-pill ${mp.insufficient_evidence ? "verdict-insuff" : "verdict-planet"}">${missionStr} · ${baseStr} · ${catIds}</span>
        </div>
        <div class="ov-param-grid">
          <div class="ov-param"><div class="ov-lbl">Mission</div><div class="ov-val">${missionStr}</div></div>
          <div class="ov-param"><div class="ov-lbl">Spectral Class</div><div class="ov-val">${spClass}</div></div>
          <div class="ov-param"><div class="ov-lbl">Effective Temp (Teff)</div><div class="ov-val">${teffStr}</div></div>
          <div class="ov-param"><div class="ov-lbl">Stellar Radius</div><div class="ov-val">${radStr}</div></div>
          <div class="ov-param"><div class="ov-lbl">Stellar Mass</div><div class="ov-val">${massStr}</div></div>
          <div class="ov-param"><div class="ov-lbl">Stellar Density (ρ★)</div><div class="ov-val">${rhoStr}</div></div>
          <div class="ov-param"><div class="ov-lbl">Luminosity</div><div class="ov-val">${lumStr}</div></div>
          <div class="ov-param"><div class="ov-lbl">Distance</div><div class="ov-val">${distStr}</div></div>
          <div class="ov-param"><div class="ov-lbl">Light-Curve Span</div><div class="ov-val">${baseStr}</div></div>
          <div class="ov-param"><div class="ov-lbl">Detected Signals</div><div class="ov-val">${cands.length}</div></div>
        </div>
      </div>

      <div class="glass-panel ov-card">
        <div class="ov-header-row">
          <div>
            <div class="chapter-k">PLANET &amp; SIGNAL TABLE</div>
            <h2 style="margin:4px 0 0;font-size:22px;">Detected Signals in ${displayStar} (${rows.length})</h2>
          </div>
        </div>
        <div class="icet-bar">
          <input type="search" id="sp-icet-filter" class="icet-filter" placeholder="Filter rows (name, verdict, size...)" value="${STAR_TABLE_STATE.filterText}" />
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
            <div class="icet-col-wrap">
              <button type="button" class="btn-pill" id="sp-icet-col-btn">Columns (${STAR_TABLE_STATE.visibleCols.size}/${STAR_TABLE_COLS.length}) ▾</button>
              <div class="icet-col-pop" id="sp-icet-col-pop">
                ${STAR_TABLE_COLS.map(c => `<label class="icet-col-chk"><input type="checkbox" data-icet-col="${c.key}" ${STAR_TABLE_STATE.visibleCols.has(c.key) ? "checked" : ""}/> ${c.label}</label>`).join("")}
              </div>
            </div>
            <button type="button" class="btn-pill" id="sp-icet-csv-btn">Download CSV ⬇</button>
          </div>
        </div>
        <div class="table-wrap" id="sp-icet-table-wrap"></div>
        <div style="margin-top:18px;">
          <div class="chapter-k">PER-SIGNAL PARAMETER &amp; VETTING DOSSIERS</div>
          ${accHtml}
        </div>
      </div>`;

    let latestFiltered = renderStarOverviewTable(rows);
    const fInput = document.getElementById("sp-icet-filter");
    if (fInput) {
      fInput.addEventListener("input", () => {
        STAR_TABLE_STATE.filterText = fInput.value;
        latestFiltered = renderStarOverviewTable(rows);
      });
    }
    const colBtn = document.getElementById("sp-icet-col-btn");
    const colPop = document.getElementById("sp-icet-col-pop");
    if (colBtn && colPop) {
      colBtn.addEventListener("click", (e) => { e.stopPropagation(); colPop.classList.toggle("open"); });
      colPop.querySelectorAll("[data-icet-col]").forEach(chk => {
        chk.addEventListener("change", () => {
          const k = chk.dataset.icetCol;
          if (chk.checked) STAR_TABLE_STATE.visibleCols.add(k);
          else if (STAR_TABLE_STATE.visibleCols.size > 1) STAR_TABLE_STATE.visibleCols.delete(k);
          else chk.checked = true;
          colBtn.textContent = `Columns (${STAR_TABLE_STATE.visibleCols.size}/${STAR_TABLE_COLS.length}) ▾`;
          latestFiltered = renderStarOverviewTable(rows);
        });
      });
    }
    const csvBtn = document.getElementById("sp-icet-csv-btn");
    if (csvBtn) {
      csvBtn.addEventListener("click", () => {
        const visCols = STAR_TABLE_COLS.filter(c => STAR_TABLE_STATE.visibleCols.has(c.key));
        const header = visCols.map(c => `"${c.label}"`).join(",");
        const csvCell = (r, key) => {
          const raw = {
            name: r.name, period: r.periodStr, depth_ppm: r.depthStr, duration_hours: r.durStr,
            rp_rearth: r.rpStr, size_class: r.size_class, teq_k: r.teqStr, insolation: r.insolStr,
            hz: r.hz, snr: r.snrStr, confidence: r.confStr, verdict: r.verdict, matches_nasa: r.matches_nasa,
          }[key] ?? "n/a";
          return `"${String(raw).replace(/"/g, '""')}"`;
        };
        const lines = (latestFiltered || rows).map(r => visCols.map(c => csvCell(r, c.key)).join(","));
        downloadBlob([header, ...lines].join("\n"), `${slug}_planets.csv`, "text/csv");
      });
    }
    if (typeof renderStarArchivePlots === "function") renderStarArchivePlots();
    if (typeof renderStarAnatomyStory === "function") renderStarAnatomyStory();
  }

  // ==================== PHASE 3: 4 OFFLINE ARCHIVE PLOTS ====================
  async function renderArchivePlotsInto(containerId, starResp) {
    const host = document.getElementById(containerId);
    if (!host || !starResp) return;
    await ensurePlotly();
    const snap = await ensureArchiveSnapshot();
    const { star_key, star_meta, star_data } = starResp;
    const displayStar = star_data?.label || star_key;
    const cands = star_data?.candidates || [];

    if (!snap || snap.missing || !Array.isArray(snap.confirmed)) {
      host.innerHTML = `
        <div class="glass-panel ov-card">
          <div class="chapter-k">NASA EXOPLANET ARCHIVE CONTEXT · 4 POPULATION PLOTS</div>
          <h2 style="margin:4px 0 8px;font-size:22px;">Archive Snapshot Not Cached</h2>
          <p style="color:#fca5a5;">
            snapshot not cached — <code>web/public/data/archive_snapshot.json</code> could not be loaded.
            Run <code>scripts/prefetch_archive_tables.py</code> once before the demo to populate real confirmed-planet &amp; KOI/TOI tables offline.
          </p>
        </div>`;
      return;
    }

    const snapDate = snap.snapshot_date || "cached snapshot";
    const prefix = containerId;
    host.innerHTML = `
      <div class="glass-panel ov-card">
        <div class="ov-header-row" style="margin-bottom:8px;">
          <div>
            <div class="chapter-k">EXOPLANET ARCHIVE POPULATION PLOTS · ${snapDate}</div>
            <h2 style="margin:4px 0 0;font-size:22px;">${displayStar} in the Exoplanet Population</h2>
          </div>
        </div>
        <div class="plots-4-grid">
          <div class="glass-panel archive-plot-box"><div class="archive-plot-div" id="${prefix}-p1"></div></div>
          <div class="glass-panel archive-plot-box"><div class="archive-plot-div" id="${prefix}-p2"></div></div>
          <div class="glass-panel archive-plot-box"><div class="archive-plot-div" id="${prefix}-p3"></div></div>
          <div class="glass-panel archive-plot-box"><div class="archive-plot-div" id="${prefix}-p4"></div></div>
        </div>
      </div>`;

    const confirmed = snap.confirmed || [];
    const hostTokens = getHostTokens(star_key, star_meta);
    const starConfirmed = confirmed.filter(r =>
      hostTokens.has(String(r.hostname || "").toLowerCase().replace(/[^a-z0-9]/g, ""))
    );

    const methodColors = {
      "Transit": "#38bdf8",
      "Radial Velocity": "#f59e0b",
      "Microlensing": "#a855f7",
      "Imaging": "#10b981",
      "Transit Timing Variations": "#ec4899",
    };
    const normMethod = (m) => (methodColors[m] ? m : "Other");
    const colorOf = (m) => methodColors[m] || "#94a3b8";
    const sampleEl = document.getElementById(`${prefix}-p1`);
    const boxH = (sampleEl && sampleEl.clientHeight) ? sampleEl.clientHeight : 460;
    const isNarrow = window.innerWidth <= 780;
    const marginCfg = { l: 68, r: 22, t: 52, b: isNarrow ? 156 : 126 };
    const plotH = Math.max(140, boxH - marginCfg.t - marginCfg.b);
    const legendY = -(70 / plotH);
    const legendCfg = {
      orientation: "h",
      y: legendY,
      yanchor: "top",
      x: 0.5,
      xanchor: "center",
      font: { size: isNarrow ? 11 : 12 },
    };

    // --- CHART A: Exoplanet Radius vs Mass (log-x) ---
    const rmByMethod = {};
    for (const r of confirmed) {
      if (r.pl_bmasse > 0 && r.pl_rade > 0) {
        const m = normMethod(r.discoverymethod);
        if (!rmByMethod[m]) rmByMethod[m] = { x: [], y: [], text: [] };
        rmByMethod[m].x.push(r.pl_bmasse);
        rmByMethod[m].y.push(r.pl_rade);
        rmByMethod[m].text.push(`${r.pl_name} (${r.pl_bmasse} M⊕, ${r.pl_rade} R⊕)`);
      }
    }
    const tracesA = Object.entries(rmByMethod).map(([m, d]) => ({
      x: d.x, y: d.y, text: d.text, mode: "markers", type: "scatter", name: m,
      marker: { size: 5, opacity: 0.45, color: colorOf(m) },
      hovertemplate: "%{text}<extra>" + m + "</extra>",
    }));
    const starRM = starConfirmed.filter(r => r.pl_bmasse > 0 && r.pl_rade > 0);
    const annA = [];
    let shapesA = [];
    if (starRM.length > 0) {
      tracesA.push({
        x: starRM.map(r => r.pl_bmasse), y: starRM.map(r => r.pl_rade),
        text: starRM.map(r => `${r.pl_name}: ${r.pl_bmasse} M⊕, ${r.pl_rade} R⊕`),
        mode: "markers",
        name: displayStar,
        marker: { size: 15, color: "rgba(250,204,21,0.28)", line: { width: 2.5, color: "#facc15" } },
        hovertemplate: "<b>%{text}</b><extra>" + displayStar + "</extra>",
      });
    } else {
      const radiiList = cands.map(c => c.physical?.rp_rearth).filter(v => v != null && v > 0);
      shapesA = radiiList.slice(0, 4).map(rp => ({
        type: "line", xref: "paper", yref: "y", x0: 0, x1: 1, y0: rp, y1: rp,
        line: { color: "#facc15", width: 1.5, dash: "dot" },
      }));
      annA.push({
        xref: "paper", yref: "paper", x: 0.03, y: 0.96, xanchor: "left", yanchor: "top", showarrow: false,
        text: `<b>${displayStar}:</b> mass not measured (radius axis only)`,
        font: { color: "#fde047", size: 12 }, bgcolor: "rgba(10,14,22,0.82)", bordercolor: "rgba(250,204,21,0.45)", borderpad: 5,
      });
    }
    Plotly.react(`${prefix}-p1`, tracesA, plotLayout("Exoplanet Radius vs Mass", {
      xaxis: { title: "Planet Mass (M⊕, log)", type: "log" },
      yaxis: { title: "Planet Radius (R⊕, log)", type: "log" },
      annotations: annA, shapes: shapesA, legend: legendCfg, margin: marginCfg,
    }), PLOTLY_CFG);

    // --- CHART B: Cumulative Exoplanet Discoveries by Year ---
    const yearMap = {};
    const yearsSet = new Set();
    const methodsOrder = ["Transit", "Radial Velocity", "Microlensing", "Imaging", "Transit Timing Variations", "Other"];
    for (const r of confirmed) {
      const yr = Number(r.disc_year);
      if (!yr || yr < 1990 || yr > 2030) continue;
      yearsSet.add(yr);
      const m = normMethod(r.discoverymethod);
      if (!yearMap[m]) yearMap[m] = {};
      yearMap[m][yr] = (yearMap[m][yr] || 0) + 1;
    }
    const yearsSorted = Array.from(yearsSet).sort((a, b) => a - b);
    const tracesB = methodsOrder.map(m => {
      let running = 0;
      const cumY = yearsSorted.map(yr => {
        running += (yearMap[m]?.[yr] || 0);
        return running;
      });
      return {
        x: yearsSorted, y: cumY, type: "bar", name: m, marker: { color: colorOf(m) },
      };
    });
    const starYears = starConfirmed.map(r => Number(r.disc_year)).filter(y => y >= 1990).sort((a, b) => a - b);
    const annB = [];
    const shapesB = [];
    if (starYears.length > 0) {
      const y0 = starYears[0];
      shapesB.push({ type: "line", xref: "x", yref: "paper", x0: y0, x1: y0, y0: 0, y1: 1, line: { color: "#facc15", width: 2.2, dash: "dash" } });
      annB.push({
        xref: "x", yref: "paper", x: y0, y: 0.95, text: `${displayStar} (${y0})`,
        showarrow: true, arrowhead: 2, ax: -36, ay: 0,
        font: { color: "#fde047", size: 12 }, bgcolor: "rgba(10,14,22,0.85)", bordercolor: "#facc15",
      });
    }
    Plotly.react(`${prefix}-p2`, tracesB, plotLayout("Cumulative Exoplanet Discoveries by Year", {
      barmode: "stack",
      xaxis: { title: "Discovery Year" }, yaxis: { title: "Cumulative Confirmed Planets", type: "linear", rangemode: "tozero" },
      shapes: shapesB, annotations: annB, legend: legendCfg, margin: marginCfg,
    }), PLOTLY_CFG);

    // --- CHART C: TESS & Kepler Candidate Radius vs Orbital Period (log-log) ---
    const candBuckets = {
      "Confirmed": { x: [], y: [], t: [], color: "#10b981" },
      "Candidate": { x: [], y: [], t: [], color: "#38bdf8" },
      "False Positive": { x: [], y: [], t: [], color: "rgba(239,68,68,0.55)" },
    };
    for (const c of (snap.candidates || [])) {
      if (!(c.period > 0 && c.radius > 0)) continue;
      const d = String(c.disp || "").toUpperCase();
      let bucket = "Candidate";
      if (d.includes("FALSE") || d === "FP" || d === "FA") bucket = "False Positive";
      else if (d.includes("CONF") || d === "CP" || d === "KP") bucket = "Confirmed";
      candBuckets[bucket].x.push(c.period);
      candBuckets[bucket].y.push(c.radius);
      candBuckets[bucket].t.push(`${c.id} (${c.mission} · ${c.disp})`);
    }
    const tracesC = Object.entries(candBuckets).map(([lbl, b]) => ({
      x: b.x, y: b.y, text: b.t, mode: "markers", type: "scatter", name: lbl,
      marker: { size: 5, opacity: 0.42, color: b.color },
      hovertemplate: "%{text}<br>P=%{x:.2f} d · R=%{y:.2f} R⊕<extra></extra>",
    }));
    const sol = snap.solar_system_refs || [];
    if (sol.length > 0) {
      tracesC.push({
        x: sol.map(s => s.pl_orbper), y: sol.map(s => s.pl_rade), text: sol.map(s => `${s.pl_name} (P=${s.pl_orbper}d, R=${s.pl_rade} R⊕)`),
        mode: "markers", name: "Solar System",
        marker: { size: 9, symbol: "diamond", color: "#e2e8f0", line: { width: 1.2, color: "#0f172a" } },
        hovertemplate: "%{text}<extra>Solar System</extra>",
      });
    }
    const kyberPts = cands.filter(c => Number(c.period) > 0 && Number(c.physical?.rp_rearth) > 0);
    if (kyberPts.length > 0) {
      tracesC.push({
        x: kyberPts.map(c => Number(c.period)),
        y: kyberPts.map(c => Number(c.physical.rp_rearth)),
        text: kyberPts.map((c, idx) => `${resolvePlanetSignalName(star_key, star_meta, c, idx, snap)}: P=${Number(c.period).toFixed(2)}d, Rp=${Number(c.physical.rp_rearth).toFixed(2)} R⊕`),
        mode: "markers",
        name: displayStar,
        marker: { size: 15, color: "rgba(250,204,21,0.3)", line: { width: 2.5, color: "#facc15" } },
        hovertemplate: "<b>%{text}</b><extra>" + displayStar + "</extra>",
      });
    }
    Plotly.react(`${prefix}-p3`, tracesC, plotLayout("TESS & Kepler Candidate Radius vs Period", {
      xaxis: { title: "Orbital Period (days, log)", type: "log" },
      yaxis: { title: "Planet Radius (R⊕, log)", type: "log" },
      legend: legendCfg, margin: marginCfg,
    }), PLOTLY_CFG);

    // --- CHART D: Exoplanet Mass vs Period (log-log) ---
    const mpByMethod = {};
    for (const r of confirmed) {
      if (r.pl_bmasse > 0 && r.pl_orbper > 0) {
        const m = normMethod(r.discoverymethod);
        if (!mpByMethod[m]) mpByMethod[m] = { x: [], y: [], text: [] };
        mpByMethod[m].x.push(r.pl_orbper);
        mpByMethod[m].y.push(r.pl_bmasse);
        mpByMethod[m].text.push(`${r.pl_name} (P=${r.pl_orbper}d, M=${r.pl_bmasse} M⊕)`);
      }
    }
    const tracesD = Object.entries(mpByMethod).map(([m, d]) => ({
      x: d.x, y: d.y, text: d.text, mode: "markers", type: "scatter", name: m,
      marker: { size: 5, opacity: 0.45, color: colorOf(m) },
      hovertemplate: "%{text}<extra>" + m + "</extra>",
    }));
    const starMP = starConfirmed.filter(r => r.pl_bmasse > 0 && r.pl_orbper > 0);
    const annD = [];
    if (starMP.length > 0) {
      tracesD.push({
        x: starMP.map(r => r.pl_orbper), y: starMP.map(r => r.pl_bmasse),
        text: starMP.map(r => `${r.pl_name}: P=${r.pl_orbper}d, M=${r.pl_bmasse} M⊕`),
        mode: "markers",
        name: displayStar,
        marker: { size: 15, color: "rgba(250,204,21,0.28)", line: { width: 2.5, color: "#facc15" } },
        hovertemplate: "<b>%{text}</b><extra>" + displayStar + "</extra>",
      });
    } else {
      annD.push({
        xref: "paper", yref: "paper", x: 0.03, y: 0.96, xanchor: "left", yanchor: "top", showarrow: false,
        text: `<b>${displayStar}:</b> mass not measured`,
        font: { color: "#fde047", size: 12 }, bgcolor: "rgba(10,14,22,0.82)", bordercolor: "rgba(250,204,21,0.45)", borderpad: 5,
      });
    }
    Plotly.react(`${prefix}-p4`, tracesD, plotLayout("Exoplanet Mass vs Orbital Period", {
      xaxis: { title: "Orbital Period (days, log)", type: "log" },
      yaxis: { title: "Planet Mass (M⊕, log)", type: "log" },
      annotations: annD, legend: legendCfg, margin: marginCfg,
    }), PLOTLY_CFG);
  }

  function renderStarArchivePlots() {
    if (APP.starResp) renderArchivePlotsInto("star-archive-plots-host", APP.starResp);
  }

  // ==================== PHASE 4: PER-STAR ANATOMY STORY ====================
  async function renderStarAnatomyStory() {
    const host = document.getElementById("star-anatomy-host");
    if (!host || !APP.starResp) return;
    await ensurePlotly();
    const { star_key, star_meta, star_data, mission_profile } = APP.starResp;
    const displayStar = star_data?.label || star_key;
    const cands = star_data?.candidates || [];
    const primary = cands[0] || null;
    const dc = star_data?.depth_comparison || {};
    const mp = mission_profile || {};
    const snap = await ensureArchiveSnapshot();

    const raw = star_data?.raw_series || {};
    const kDepth = Number(dc.kyber_depth_ppm || primary?.depth_ppm || 0);
    const nDepth = Number(dc.naive_depth_ppm || 0);
    const pctPreserved = kDepth > 0 && nDepth > 0 ? Math.round((100 * nDepth) / kDepth) : null;

    const cleanTxt = kDepth > 0 && pctPreserved !== null
      ? `KYBER masks in-transit cadences before computing the rolling baseline, preserving <strong>${kDepth.toFixed(1)} ppm</strong> core depth whereas a naive unmasked rolling median attenuates the dip to <strong>${nDepth.toFixed(1)} ppm</strong> (${pctPreserved}% preserved).`
      : `Masked iterative biweight detrending removes slow stellar rotation (${Number(star_data?.time_span_days || 0).toFixed(1)} d baseline, ${Number(star_data?.n_points || 0).toLocaleString()} cadences) without erasing narrow planetary dips.`;

    const sdeTxt = primary
      ? `Box Least Squares → Transit Least Squares locked onto <strong>P = ${Number(primary.period).toFixed(4)} d</strong> with <strong>TLS SDE = ${Number(primary.sde).toFixed(1)}</strong> (BLS SDE = ${Number(primary.bls_sde || primary.sde).toFixed(1)}, SNR = ${Number(primary.snr).toFixed(1)}).`
      : `Iterative BLS/TLS searched the detrended flux across this ${Number(star_data?.time_span_days || 0).toFixed(1)} d baseline; no periodic peak cleared KYBER's detection gate (SDE threshold).`;

    const primaryGates = primary?.vetting?.gates || [];
    const gateChipsHtml = primaryGates.map(g => {
      const cls = g.flagged ? (g.severity === "HARD" ? "hard" : "soft") : "";
      const icon = g.flagged ? (g.severity === "HARD" ? "🔴" : "🟠") : "🟢";
      return `<div class="gate-chip ${cls}" style="font-size:13px;padding:6px 12px;">${icon} ${g.name}: ${g.flagged ? `FLAG (${g.severity})` : "PASS"}</div>`;
    }).join("") || `<span style="color:#94a3b8;">No candidate signals to vet on this target.</span>`;

    const isImpostor = cands.some(c =>
      c.ml?.final_verdict === "LIKELY FALSE POSITIVE" ||
      c.physical?.is_eb_companion ||
      (c.vetting?.gates || []).some(g => g.flagged && g.severity === "HARD")
    );

    const signalReasonsHtml = cands.length ? cands.map((c, idx) => {
      const name = resolvePlanetSignalName(star_key, star_meta, c, idx, snap);
      const ml = c.ml || {};
      const vet = c.vetting || {};
      const verdict = c.insufficient_evidence ? "INSUFFICIENT EVIDENCE" : (ml.final_verdict || "n/a");
      const conf = formatConfidenceCap(c).text;
      const flagged = (vet.gates || []).filter(g => g.flagged);
      const passedCount = (vet.gates || []).length - flagged.length;
      const cls = verdict === "PLANET CANDIDATE" ? "verdict-planet"
        : (verdict === "LIKELY FALSE POSITIVE" ? "verdict-fp"
          : (verdict === "INSUFFICIENT EVIDENCE" ? "verdict-insuff" : "verdict-review"));

      const reasonSummary = flagged.length
        ? `KYBER flagged <strong>${name}</strong> on ${flagged.map(g => `${g.name} [${g.severity}]`).join(", ")}: ${flagged.map(g => g.reason).join(" · ")}`
        : `KYBER accepted <strong>${name}</strong> with ${passedCount}/5 physics gates clean: consistent odd (${Number(c.depth_odd_ppm || c.depth_ppm).toFixed(0)} ppm) vs even (${Number(c.depth_even_ppm || c.depth_ppm).toFixed(0)} ppm) transits (${Number(c.odd_even_mismatch || 0).toFixed(2)}σ), no secondary eclipse, and duration matching Kepler's 3rd Law.`;

      return `
        <div class="ov-param" style="margin-top:10px;${flagged.some(g => g.severity === "HARD") ? "border-color:rgba(239,68,68,0.45);background:rgba(127,29,29,0.18);" : ""}">
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:6px;">
            <strong style="font-size:17px;color:#f8fafc;">${name} &nbsp;<span style="color:#94a3b8;font-weight:500;">P = ${Number(c.period).toFixed(4)} d · δ = ${Number(c.depth_ppm).toFixed(1)} ppm</span></strong>
            <span class="verdict-pill ${cls}">${verdict} · Score ${conf}</span>
          </div>
          <p style="margin:0;color:#cbd5e1;">${reasonSummary}</p>
          ${c.scientific_conclusion ? `<p style="margin:6px 0 0;color:#7dd3fc;"><strong>Summary:</strong> ${c.scientific_conclusion}</p>` : ""}
        </div>`;
    }).join("") : `<div class="ov-param" style="margin-top:10px;"><p style="margin:0;color:#94a3b8;">${mp.insufficient_evidence ? "Baseline is short (" + Number(star_data?.time_span_days || 0).toFixed(1) + " d); multi-sector stitching is required before ruling out longer-period planets." : "No periodic transit candidates surpassed the detection threshold in this light curve."}</p></div>`;

    host.innerHTML = `
      <div class="glass-panel ov-card">
        <div class="ov-header-row">
          <div>
            <div class="chapter-k">SIGNAL PIPELINE GRAPHS</div>
            <h2 style="margin:4px 0 0;font-size:24px;">${displayStar} — Light Curve, Cleaning &amp; Vetting</h2>
          </div>
        </div>
        <div class="anat-story-grid">
          <div class="glass-panel anat-story-step">
            <h3 style="margin:0;">01 · Raw Light Curve</h3>
            <div id="sp-anat-raw" style="width:100%;height:280px;"></div>
          </div>
          <div class="glass-panel anat-story-step">
            <h3 style="margin:0;">02 · Transit-Safe vs. Naive Detrending</h3>
            <div id="sp-anat-clean" style="width:100%;height:280px;"></div>
          </div>
          <div class="glass-panel anat-story-step">
            <h3 style="margin:0;">03 · BLS Periodogram</h3>
            <div id="sp-anat-bls" style="width:100%;height:280px;"></div>
          </div>
          <div class="glass-panel anat-story-step">
            <h3 style="margin:0;">04 · Phase-Folded Profile &amp; 5 Gates</h3>
            <div class="gate-pill-row" style="margin:4px 0;">${gateChipsHtml}</div>
            <div id="sp-anat-fold" style="width:100%;height:245px;"></div>
          </div>
        </div>
      </div>`;

    if (raw.time && raw.flux) {
      Plotly.react("sp-anat-raw", [
        { x: raw.time, y: raw.flux, mode: "markers", marker: { size: 2.5, color: "rgba(148,163,184,0.5)" }, name: "Raw Flux" },
        { x: raw.time, y: raw.trend, mode: "lines", line: { color: "#f59e0b", width: 1.8 }, name: "Masked Trend" },
      ], plotLayout("", { margin: { l: 52, r: 12, t: 36, b: 44 }, xaxis: { title: "Time (d)" }, yaxis: { title: "Flux" }, showlegend: true, legend: { orientation: "h", y: 1.02, yanchor: "bottom", x: 0 } }), PLOTLY_CFG);
    }

    const cleanTraces = [];
    if (star_data?.naive_series) cleanTraces.push({ x: star_data.naive_series.time, y: star_data.naive_series.flux, mode: "markers", marker: { size: 2.5, color: "rgba(244,63,94,0.45)" }, name: "Naive Median" });
    if (star_data?.clean_series) cleanTraces.push({ x: star_data.clean_series.time, y: star_data.clean_series.flux, mode: "markers", marker: { size: 2.5, color: "rgba(56,189,248,0.72)" }, name: "KYBER Safe" });
    Plotly.react("sp-anat-clean", cleanTraces, plotLayout("", { margin: { l: 52, r: 12, t: 36, b: 44 }, xaxis: { title: "Time (d)" }, yaxis: { title: "Normalized Flux" }, legend: { orientation: "h", y: 1.02, yanchor: "bottom", x: 0 } }), PLOTLY_CFG);

    const bls = primary?.bls_periodogram || {};
    if (bls.periods && bls.periods.length > 2) {
      const mx = Math.max(...bls.power, 1e-6);
      Plotly.react("sp-anat-bls", [
        { x: bls.periods, y: bls.power, mode: "lines", line: { color: "#38bdf8", width: 1.5 }, fill: "tozeroy", fillcolor: "rgba(56,189,248,0.12)", name: "BLS Power" },
        { x: [primary.period, primary.period], y: [0, mx * 1.04], mode: "lines", line: { color: "#10b981", width: 2, dash: "dash" }, name: `P=${Number(primary.period).toFixed(3)}d` },
      ], plotLayout("", { margin: { l: 52, r: 12, t: 36, b: 44 }, xaxis: { title: "Period (d)" }, yaxis: { title: "Power" }, legend: { orientation: "h", y: 1.02, yanchor: "bottom", x: 0 } }), PLOTLY_CFG);
    } else {
      Plotly.react("sp-anat-bls", [], plotLayout("No periodic peak above threshold", { margin: { l: 40, r: 10, t: 36, b: 28 } }), PLOTLY_CFG);
    }

    if (primary && primary.folded?.phase) {
      const durPh = primary.duration_days / Math.max(primary.period, 1e-6);
      const hw = isImpostor ? 0.55 : Math.min(0.45, Math.max(0.01, 2.5 * durPh));
      const xs = [], ys = [], mxs = [], mys = [];
      (primary.folded.phase || []).forEach((v, i) => {
        if (Math.abs(v) <= hw) { xs.push(v); ys.push((primary.folded.flux[i] - 1) * 1e6); }
      });
      (primary.folded.model_phase || []).forEach((v, i) => {
        if (Math.abs(v) <= hw) { mxs.push(v); mys.push((primary.folded.model_flux[i] - 1) * 1e6); }
      });
      Plotly.react("sp-anat-fold", [
        { x: xs, y: ys, mode: "markers", marker: { size: 3.5, color: isImpostor ? "rgba(239,68,68,0.6)" : "rgba(56,189,248,0.65)" }, name: "Folded Flux" },
        { x: mxs, y: mys, mode: "lines", line: { color: "#f59e0b", width: 2 }, name: "Model Fit" },
      ], plotLayout(isImpostor ? "Full Phase Fold (check Phase ±0.5 secondary dip)" : "Phase-Folded Transit Profile", {
        margin: { l: 52, r: 10, t: 28, b: 32 }, xaxis: { title: "Orbital Phase" }, yaxis: { title: "ΔFlux (ppm)" }, showlegend: false,
      }), PLOTLY_CFG);
    } else {
      Plotly.react("sp-anat-fold", [], plotLayout("No transit profile (0 signals detected)", { margin: { l: 40, r: 10, t: 36, b: 28 } }), PLOTLY_CFG);
    }
  }

  function registerUploadedStar(respData) {
    const key = respData.star_key;
    const slug = String(key).trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    const cands = respData.star_data?.candidates || [];
    const label = respData.star_data?.label || key;
    if (!(APP.starList || []).some(s => s.key === key)) {
      APP.starList.unshift({
        key,
        slug,
        label,
        short_label: label,
        catalog_id: key,
        mission: "Custom CSV",
        signal_count: cands.length,
        aliases: [key, slug, label],
      });
    }
    const sel = document.getElementById("global-star-select");
    if (sel && !Array.from(sel.options).some(o => o.value === key)) {
      const opt = document.createElement("option");
      opt.value = key;
      opt.textContent = `${label} (Custom CSV)`;
      sel.insertBefore(opt, sel.firstChild);
    }
    return slug;
  }

  const DEFAULT_PHYSICS_GATES = [
    { name: "Odd/Even Depth Mismatch", severity: "HARD", hint: "Comparing alternating odd vs. even transit depths (≤ 3.0σ)..." },
    { name: "Secondary Eclipse Check", severity: "HARD", hint: "Scanning phase 0.5 ± 0.1 for companion occultation dip..." },
    { name: "Duration Consistency (Kepler 3rd Law)", severity: "HARD", hint: "Testing transit chord duration against stellar density ρ★..." },
    { name: "V-Shape vs. U-Shape Geometry", severity: "SOFT", hint: "Measuring trapezoid flat-bottom core vs. grazing V-shape..." },
    { name: "Period Alias Check (P/2, 2P, 3P)", severity: "SOFT", hint: "Checking harmonic power ratio across P/2, P, 2P, and 3P..." },
  ];

  let homeGateTimers = [];
  function clearHomeGateTimers() {
    while (homeGateTimers.length) clearTimeout(homeGateTimers.pop());
  }

  function renderHomeGateScanner(summaryEl, fileName) {
    clearHomeGateTimers();
    if (!summaryEl) return;
    const rows = DEFAULT_PHYSICS_GATES.map((g, idx) => `
      <div class="gate-anim-row" id="home-gate-row-${idx}">
        <div class="gate-anim-hdr">
          <span class="gate-anim-title"><span class="gate-status-dot"></span><span>${g.name}</span></span>
          <span class="gate-anim-badge">TESTING [${g.severity}]</span>
        </div>
        <div class="gate-anim-reason">${g.hint}</div>
        <div class="gate-scan-track"><div class="gate-scan-fill" style="animation-delay:${idx * 120}ms;"></div></div>
      </div>
    `).join("");
    summaryEl.innerHTML = `
      <div class="yt-meta" id="home-gate-hdr-kicker" style="color:var(--cyan);">LIVE PHYSICS VETTING · RUNNING 5 GATES ON ${fileName}</div>
      <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; margin-top:4px;">
        <h3 style="margin:0; font-size:16.5px;">Checking Physics Lie-Detectors...</h3>
        <span class="verdict-pill verdict-insuff" id="home-gate-verdict-pill">VETTING 0/5</span>
      </div>
      <div class="gate-anim-list" id="home-gate-anim-list">${rows}</div>
      <div id="home-gate-footer-actions"></div>
    `;
    summaryEl.style.display = "block";
  }

  function animateHomeGateCompletion(summaryEl, data, slug) {
    clearHomeGateTimers();
    if (!summaryEl) return;
    const sd = data.star_data || {};
    const cands = sd.candidates || [];
    const lead = cands[0] || null;
    const gates = lead?.vetting?.gates?.length ? lead.vetting.gates : DEFAULT_PHYSICS_GATES.map(g => ({ ...g, flagged: false, reason: "Verified clean." }));

    // Ensure scanner scaffold is visible cleanly (useful for Replay button too)
    if (!document.getElementById("home-gate-anim-list")) {
      renderHomeGateScanner(summaryEl, sd.label || data.star_key);
    }
    // Reset all rows to scanning before sequential unlock (for clean replay)
    gates.forEach((g, idx) => {
      const row = document.getElementById(`home-gate-row-${idx}`);
      if (!row) return;
      row.classList.remove("is-passed", "is-hard", "is-soft");
      const badge = row.querySelector(".gate-anim-badge");
      const reason = row.querySelector(".gate-anim-reason");
      if (badge) badge.textContent = `TESTING [${g.severity || "GATE"}]`;
      if (reason) reason.textContent = DEFAULT_PHYSICS_GATES[idx]?.hint || "Evaluating physics observable...";
    });
    const footerEl = document.getElementById("home-gate-footer-actions");
    if (footerEl) footerEl.innerHTML = "";

    const hdrKicker = document.getElementById("home-gate-hdr-kicker");
    const hdrTitle = summaryEl.querySelector("h3");
    const vPill = document.getElementById("home-gate-verdict-pill");

    if (!lead) {
      if (hdrKicker) hdrKicker.textContent = `UPLOAD COMPLETE · ${sd.n_points || "?"} CADENCES ANALYZED`;
      if (hdrTitle) hdrTitle.textContent = sd.label || data.star_key;
      if (vPill) { vPill.textContent = "0 SIGNALS"; vPill.className = "verdict-pill verdict-insuff"; }
      if (footerEl) footerEl.innerHTML = `<div class="home-upload-cand-row"><span>No periodic transits exceeded the SDE detection threshold.</span></div>`;
      return;
    }

    if (hdrTitle) hdrTitle.textContent = `${sd.label || data.star_key} · Signal #${lead.candidate_index} (P=${Number(lead.period).toFixed(4)} d)`;
    let passedCount = 0;

    gates.forEach((g, idx) => {
      const t = setTimeout(() => {
        const row = document.getElementById(`home-gate-row-${idx}`);
        if (!row) return;
        const isFlag = Boolean(g.flagged);
        const sev = String(g.severity || "HARD").toUpperCase();
        row.classList.add(isFlag ? (sev === "HARD" ? "is-hard" : "is-soft") : "is-passed");
        if (!isFlag) passedCount += 1;
        const badge = row.querySelector(".gate-anim-badge");
        const reason = row.querySelector(".gate-anim-reason");
        if (badge) badge.textContent = `${isFlag ? "FLAG" : "PASS"} [${sev}]`;
        if (reason) reason.textContent = g.reason || "Check completed.";
        if (vPill) vPill.textContent = `VETTING ${idx + 1}/${gates.length}`;

        if (idx === gates.length - 1) {
          const finalTimer = setTimeout(() => {
            const verdict = lead.insufficient_evidence ? "INSUFFICIENT EVIDENCE" : (lead.ml?.final_verdict || "NEEDS REVIEW");
            const cls = verdict === "PLANET CANDIDATE" ? "verdict-planet" : (verdict === "LIKELY FALSE POSITIVE" ? "verdict-fp" : (lead.insufficient_evidence ? "verdict-insuff" : "verdict-review"));
            const sc = lead.ml?.calibrated_score != null ? ` · ${Math.round(lead.ml.calibrated_score)}/100` : "";
            if (hdrKicker) {
              hdrKicker.style.color = passedCount === gates.length ? "var(--emerald)" : "var(--amber)";
              hdrKicker.textContent = `5 PHYSICS VETTING GATES RESOLVED (${passedCount}/${gates.length} PASSED) · ${cands.length} ${cands.length === 1 ? "SIGNAL" : "SIGNALS"}`;
            }
            if (vPill) { vPill.textContent = `${verdict}${sc}`; vPill.className = `verdict-pill ${cls}`; }
            if (footerEl) {
              const extraHtml = cands.length > 1
                ? `<div style="font-size:12px;color:var(--text-muted);margin:6px 0 8px 0;font-family:var(--font-mono);">+${cands.length - 1} additional signal recovered (${cands.slice(1).map(x => `#${x.candidate_index}: P=${Number(x.period).toFixed(4)}d · ${Math.round(x.depth_ppm)} ppm`).join(", ")})</div>`
                : "";
              footerEl.innerHTML = `${extraHtml}
                <div style="display:flex; gap:10px; flex-wrap:wrap; margin-top:8px;">
                  <button type="button" class="btn-white" id="home-csv-open-analysis">Open Full Analysis Workbench →</button>
                  <button type="button" class="btn-pill" id="home-csv-replay-gates">↻ Replay Gate Animation</button>
                  <button type="button" class="btn-dark" id="home-csv-open-star">Explore 3D Star Page</button>
                </div>`;
              document.getElementById("home-csv-open-analysis")?.addEventListener("click", () => {
                APP.animateWorkbenchGates = true;
                APP.subView = "workbench";
                navigateTo(`#/star/${slug}/analysis`);
              });
              document.getElementById("home-csv-replay-gates")?.addEventListener("click", () => {
                animateHomeGateCompletion(summaryEl, data, slug);
              });
              document.getElementById("home-csv-open-star")?.addEventListener("click", () => navigateTo(`#/star/${slug}`));
            }
          }, 260);
          homeGateTimers.push(finalTimer);
        }
      }, 280 + idx * 420);
      homeGateTimers.push(t);
    });
  }

  async function uploadCsvFile(file) {
    const fd = new FormData();
    fd.append("file", file);
    const r = await fetch("/api/upload", { method: "POST", body: fd });
    if (!r.ok) {
      let msg = `HTTP ${r.status}`;
      try { const err = await r.json(); if (err?.detail) msg = err.detail; } catch (_) {}
      throw new Error(msg);
    }
    const data = await r.json();
    const slug = registerUploadedStar(data);
    APP.starResp = data;
    APP.starKey = data.star_key;
    APP.starSlug = slug;
    APP.selectedCandIdx = 0;
    APP.animateWorkbenchGates = true;
    const sel = document.getElementById("global-star-select");
    if (sel) sel.value = data.star_key;
    updateDesktopScene(data.orbital_payload);
    renderDesktopHUD();
    syncAnatomyToStar();
    return { data, slug };
  }

  function setupHomeCsvUpload() {
    const dropzone = document.getElementById("home-csv-dropzone");
    const input = document.getElementById("home-csv-input");
    const pickBtn = document.getElementById("home-csv-pick-btn");
    const statusEl = document.getElementById("home-csv-status");
    const placeholderEl = document.getElementById("home-csv-placeholder");
    const summaryEl = document.getElementById("home-csv-summary");
    if (!dropzone || !input) return;

    const processFile = async (file) => {
      if (!file) return;
      if (statusEl) statusEl.textContent = `Uploading "${file.name}" & testing 5 Physics Vetting Gates...`;
      if (pickBtn) { pickBtn.disabled = true; pickBtn.textContent = "Analyzing..."; }
      if (placeholderEl) placeholderEl.style.display = "none";
      renderHomeGateScanner(summaryEl, file.name);
      try {
        const { data, slug } = await uploadCsvFile(file);
        const sd = data.star_data || {};
        if (statusEl) statusEl.textContent = `Analyzed ${sd.n_points || "?"} cadences (${Number(sd.time_span_days || 0).toFixed(1)} d) in ${sd.runtime_sec || "?"}s.`;
        animateHomeGateCompletion(summaryEl, data, slug);
      } catch (err) {
        clearHomeGateTimers();
        if (statusEl) statusEl.textContent = `Upload error: ${err.message}`;
        if (summaryEl) {
          summaryEl.innerHTML = `<div class="yt-meta" style="color:#f87171;">UPLOAD FAILED</div><p style="margin:8px 0 0 0;font-size:13.5px;color:var(--text-muted);">${err.message}</p>`;
        }
      } finally {
        if (pickBtn) { pickBtn.disabled = false; pickBtn.textContent = "Choose CSV File"; }
        input.value = "";
      }
    };

    pickBtn?.addEventListener("click", (e) => { e.stopPropagation(); input.click(); });
    dropzone.addEventListener("click", () => input.click());
    dropzone.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); input.click(); } });
    input.addEventListener("change", (e) => processFile(e.target.files?.[0]));
    dropzone.addEventListener("dragover", (e) => { e.preventDefault(); dropzone.classList.add("drag-over"); });
    dropzone.addEventListener("dragleave", () => dropzone.classList.remove("drag-over"));
    dropzone.addEventListener("drop", (e) => {
      e.preventDefault();
      dropzone.classList.remove("drag-over");
      const f = e.dataTransfer?.files?.[0];
      if (f) processFile(f);
    });
  }

  function setupStarSearch() {
    const triggerBtn = document.getElementById("nav-search-btn");
    const backdrop = document.getElementById("star-search-backdrop");
    const modal = document.getElementById("star-search-modal");
    const input = document.getElementById("star-search-input");
    const closeBtn = document.getElementById("star-search-close");
    const pop = document.getElementById("star-search-results");
    const tabBar = document.getElementById("star-search-tabs");
    const tabSlider = document.getElementById("search-tab-slider");
    if (!input || !pop) return;

    let activeIdx = -1;
    let activeTab = "all";
    let currentMatches = [];

    const syncSlider = () => {
      if (!tabBar || !tabSlider) return;
      const activeEl = tabBar.querySelector(".search-tab.active");
      if (!activeEl) return;
      tabSlider.style.width = `${activeEl.offsetWidth}px`;
      tabSlider.style.transform = `translateX(${activeEl.offsetLeft}px)`;
    };

    const openSearchModal = () => {
      if (backdrop) {
        backdrop.classList.add("open");
        backdrop.setAttribute("aria-hidden", "false");
      }
      if (triggerBtn) {
        triggerBtn.classList.add("active");
        triggerBtn.setAttribute("aria-expanded", "true");
      }
      renderSuggestions(input.value);
      requestAnimationFrame(() => {
        syncSlider();
        input.focus();
      });
    };

    const closePop = () => {
      if (backdrop) {
        backdrop.classList.remove("open");
        backdrop.setAttribute("aria-hidden", "true");
      }
      if (triggerBtn) {
        triggerBtn.classList.remove("active");
        triggerBtn.setAttribute("aria-expanded", "false");
      }
      pop.classList.remove("open");
      activeIdx = -1;
    };

    const filterByTab = (list) => {
      if (activeTab === "core") return list.filter(s => String(s.group || "").includes("Core"));
      if (activeTab === "kepler") return list.filter(s => String(s.mission || "").toLowerCase() === "kepler");
      if (activeTab === "tess") return list.filter(s => String(s.mission || "").toLowerCase() === "tess");
      if (activeTab === "unseen") return list.filter(s => s.is_unseen || String(s.group || "").includes("Unseen"));
      return list;
    };

    const scoreMatch = (s, qRaw, qNorm) => {
      if (!qNorm) return 1;
      const fields = [s.short_label, s.key, s.slug, s.catalog_id, s.kepid ? `KIC ${s.kepid}` : "", s.tic_id ? `TIC ${s.tic_id}` : "", ...(s.aliases || [])];
      let best = 0;
      for (const f of fields) {
        if (!f) continue;
        const fn = normSearchStr(f);
        const fl = String(f).toLowerCase();
        if (fl === qRaw || fn === qNorm) best = Math.max(best, 100);
        else if (fn.startsWith(qNorm)) best = Math.max(best, 80);
        else if (fn.includes(qNorm) || fl.includes(qRaw)) best = Math.max(best, 60);
        else {
          const compactF = fn.replace(/\s+/g, "");
          const compactQ = qNorm.replace(/\s+/g, "");
          if (compactQ && compactF.includes(compactQ)) best = Math.max(best, 50);
        }
      }
      return best;
    };

    const renderSuggestions = (query) => {
      const qRaw = String(query || "").trim().toLowerCase();
      const qNorm = normSearchStr(query);
      const allStars = APP.starList || [];
      const tabFiltered = filterByTab(allStars);

      if (!qNorm) {
        currentMatches = tabFiltered;
      } else {
        currentMatches = tabFiltered
          .map(s => ({ star: s, score: scoreMatch(s, qRaw, qNorm) }))
          .filter(x => x.score > 0)
          .sort((a, b) => b.score - a.score)
          .map(x => x.star);
      }
      activeIdx = currentMatches.length > 0 ? 0 : -1;

      if (currentMatches.length === 0) {
        const availHtml = allStars.map(s => {
          const sigN = s.signal_count ?? 0;
          return `<button type="button" class="search-item" data-pick-slug="${s.slug}">
            <span class="search-item-main">${s.short_label}<small>${s.catalog_id || s.key}</small></span>
            <span class="search-badges">
              <span class="search-mission-badge">${s.mission || "Kepler"}</span>
              <span class="search-sig-badge">${sigN} sig</span>
            </span>
          </button>`;
        }).join("");
        pop.innerHTML = `<div class="search-empty-msg">Not in the offline cache. Available stars (${allStars.length}):</div>${availHtml}`;
      } else {
        pop.innerHTML = currentMatches.map((s, idx) => {
          const sigN = s.signal_count ?? 0;
          return `<button type="button" class="search-item${idx === activeIdx ? " active" : ""}" data-pick-slug="${s.slug}" role="option">
            <span class="search-item-main">${s.short_label}<small>${s.catalog_id || s.detail_label || s.key}</small></span>
            <span class="search-badges">
              <span class="search-mission-badge">${s.mission || "Kepler"}</span>
              <span class="search-sig-badge">${sigN} ${sigN === 1 ? "signal" : "signals"}</span>
            </span>
          </button>`;
        }).join("");
      }

      pop.querySelectorAll("[data-pick-slug]").forEach(btn => {
        btn.addEventListener("mousedown", (e) => {
          e.preventDefault();
          const slug = btn.dataset.pickSlug;
          input.value = "";
          closePop();
          navigateTo(`#/star/${slug}`);
        });
      });
      pop.classList.add("open");
    };

    if (triggerBtn) {
      triggerBtn.addEventListener("click", () => {
        if (backdrop?.classList.contains("open")) closePop();
        else openSearchModal();
      });
    }
    if (closeBtn) closeBtn.addEventListener("click", closePop);
    if (backdrop) {
      backdrop.addEventListener("click", (e) => {
        if (e.target === backdrop) closePop();
      });
    }
    if (tabBar) {
      tabBar.querySelectorAll(".search-tab").forEach(tabBtn => {
        tabBtn.addEventListener("click", () => {
          activeTab = tabBtn.dataset.searchTab || "all";
          tabBar.querySelectorAll(".search-tab").forEach(t => {
            const on = t === tabBtn;
            t.classList.toggle("active", on);
            t.setAttribute("aria-selected", on ? "true" : "false");
          });
          syncSlider();
          pop.classList.add("tab-switching");
          setTimeout(() => {
            renderSuggestions(input.value);
            pop.classList.remove("tab-switching");
          }, 90);
        });
      });
      window.addEventListener("resize", syncSlider);
    }

    input.addEventListener("focus", () => renderSuggestions(input.value));
    input.addEventListener("input", () => renderSuggestions(input.value));
    input.addEventListener("keydown", (e) => {
      const items = pop.querySelectorAll("[data-pick-slug]");
      if (e.key === "ArrowDown" && items.length) {
        e.preventDefault();
        activeIdx = (activeIdx + 1) % items.length;
        items.forEach((el, i) => el.classList.toggle("active", i === activeIdx));
        items[activeIdx].scrollIntoView({ block: "nearest" });
      } else if (e.key === "ArrowUp" && items.length) {
        e.preventDefault();
        activeIdx = (activeIdx - 1 + items.length) % items.length;
        items.forEach((el, i) => el.classList.toggle("active", i === activeIdx));
        items[activeIdx].scrollIntoView({ block: "nearest" });
      } else if (e.key === "Enter") {
        e.preventDefault();
        if (currentMatches.length > 0) {
          const chosen = currentMatches[Math.max(0, activeIdx)] || currentMatches[0];
          input.value = "";
          closePop();
          navigateTo(`#/star/${chosen.slug}`);
        } else {
          const fallbackSlug = normSearchStr(input.value).replace(/\s+/g, "-") || "unknown";
          closePop();
          navigateTo(`#/star/${fallbackSlug}`);
        }
      } else if (e.key === "Escape") {
        closePop();
        input.blur();
      }
    });
    document.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        openSearchModal();
      } else if (e.key === "Escape" && backdrop?.classList.contains("open")) {
        closePop();
      }
    });
  }

  // ==================== BOOTSTRAP ====================
  async function boot() {
    initTheme();
    document.querySelectorAll("#analysis-subnav .nav-pill").forEach(b => b.addEventListener("click", () => switchSubView(b.dataset.sub)));
    document.getElementById("btn-news-to-anatomy").addEventListener("click", () => navigateTo("#/anatomy"));
    document.getElementById("btn-reset-demo")?.addEventListener("click", async () => {
      const sInp = document.getElementById("star-search-input");
      if (sInp) sInp.value = "";
      document.getElementById("star-search-backdrop")?.classList.remove("open");
      document.getElementById("nav-search-btn")?.classList.remove("active");
      document.getElementById("controls-drawer")?.classList.add("closed");
      APP.selectedCandIdx = 0;
      await loadStar("Kepler-10");
      navigateTo("#/");
    });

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
    const rerunBtn = document.getElementById("wb-rerun-btn");
    rerunBtn.addEventListener("click", async () => {
      rerunBtn.disabled = true;
      rerunBtn.textContent = "↻ Re-running...";
      try {
        const r = await fetch(`/api/star/${encodeURIComponent(APP.starKey)}/rerun`, { method: "POST" });
        if (r.ok) {
          APP.starResp = await r.json();
          renderWorkbench();
          updateDesktopScene(APP.starResp.orbital_payload);
          syncAnatomyToStar();
        }
      } finally {
        rerunBtn.disabled = false;
        rerunBtn.textContent = "↻ Re-run Live Pipeline";
      }
    });
    document.getElementById("wb-csv-input").addEventListener("change", async e => {
      const f = e.target.files?.[0]; if (!f) return;
      try {
        await uploadCsvFile(f);
        renderWorkbench();
      } catch (err) {
        alert(`CSV upload failed: ${err.message}`);
      } finally {
        e.target.value = "";
      }
    });

    setupHomeCsvUpload();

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
    if (sel) {
      sel.innerHTML = APP.starList.map(s => `<option value="${s.key}">${s.short_label}</option>`).join("");
      sel.addEventListener("change", () => {
        navigateTo(`#/star/${starKeyToSlug(sel.value)}`);
      });
    }
    setupStarSearch();

    setupAnatomy();
    window.addEventListener("hashchange", handleRouteChange);

    // Responsive auto-resize for Three.js, all Plotly graphs, and Anatomy canvases
    let resizeTimer = null;
    window.addEventListener("resize", () => {
      onDesktopResize();
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        if (window.Plotly?.Plots?.resize) {
          document.querySelectorAll(".js-plotly-plot").forEach(el => {
            if (el.offsetParent !== null) {
              try { window.Plotly.Plots.resize(el); } catch (_e) {}
            }
          });
        }
        if (window._markAnatAllDirty) window._markAnatAllDirty();
      }, 110);
    });

    if (!window.location.hash || window.location.hash === "#/" || window.location.hash === "#") {
      await Promise.all([loadStar("Kepler-10"), loadNewsGallery()]);
      updateNavbarCrumb("desktop", "Kepler-10");
    } else {
      await loadNewsGallery();
      await handleRouteChange();
    }
  }

  boot().catch(err => console.error("KYBER boot error:", err));
})();
