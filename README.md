# KYBER — Exoplanet Signal Hunter (Team Synergy · SW-3)

KYBER is an offline-capable exoplanet transit detection, physics vetting, and 3D star-system exploration workbench built for **StarForge (SW-3)**.

## Architecture & Key Metrics
- **Ingest (`kyber/ingest.py`)**: Local Parquet cache (`data/cache/`), custom CSV uploads (`time`, `flux`, optional `flux_err`), and NASA MAST search via `lightkurve`.
- **Transit-Safe Cleaning (`kyber/clean.py`)**: Transit-masked biweight detrending (`wotan`) with upward-only `3σ` clipping, preserving true transit depths compared to unmasked rolling medians.
- **Dual Detection (`kyber/detect.py`)**: Fast `BoxLeastSquares` shortlist (`period_grid`) followed by limb-darkened `transitleastsquares` + `batman` fitting and iterative multi-planet masking.
- **Physics Vetting (`kyber/vet.py`)**: 5 automated gates (`odd_even`, `secondary_eclipse`, `duration_anomaly`, `v_shape`, `period_alias`) with Pont et al. (2006) $\beta$ red-noise uncertainty inflation.
- **ML Fusion & Explainability (`kyber/model.py`)**: 201-bin PyTorch 1D-CNN with Grad-CAM + isotonic-calibrated XGBoost trained with **zero NASA catalog disposition/vetting flags (`koi_fpflag_*`)**.
  - **KOI Catalog Benchmark** (`kepid`-grouped split; 38.0% confirmed planets vs. ~1:100 raw-telescope prior, random PR-AUC baseline = `0.380`): evaluated on 6 pure measured observables (`koi_period`, `koi_depth`, `koi_duration`, `koi_model_snr`, `koi_srho`, `duration_ratio`).
  - **Synthetic Injection-Recovery (`SNR ≥ 7.1`)**: `98.9%` recovery (`< 1%` period error) on a 10×10 `batman` Depth × Period grid.
  - **Physical Properties (`kyber/orbital3d.py` / `kyber/vet.py`)**: Derives planet radius ($R_\oplus$), size class, semi-major axis (AU), equilibrium temperature ($T_{\text{eq}}$ assuming Bond albedo $A_B = 0.3$), insolation ($S_\oplus$), and conservative Kopparapu HZ status using KOI/TOI stellar metadata (fallback solar values tagged `schematic`).

## Fine-Tuned Astrophysics Narrator (AutoScientist LoRA)
KYBER pairs quantitative vetting with a domain-adapted astrophysics narrator (`scripts/kyber_narrator.py`, exposed via `POST /api/explain` and the **AI Vetting Narrator** panel in Vetting Workbench):
- **Training Summary (`trainer_state.json` / `adapter_config.json`)**:
  - **AutoScientist Run ID**: `b578a5e4-8ecd-4acf-8606-5ae2dbbacf47` (`best_win_rate: 0.4211`)
  - **Base Model & Adapter**: `togethercomputer/gpt-oss-120b-bf16` with PEFT `0.15.1` LoRA (`r=4`, `lora_alpha=8`, `lora_dropout=0.0`, `target_modules=["q_proj", "v_proj"]`)
  - **Training Progress**: 1 epoch (`24` optimizer steps, `train_batch_size=1`, cosine LR `5e-5 -> 5.21e-6`, `0` NaN batches); training loss decreased from `2.7108` (step 1) to `1.6700` at step 24 (min `1.5595` at step 20), while eval loss decreased monotonically from `2.0325` (step 8) to `1.8178` (step 12), `1.6783` (step 16), `1.6080` (step 20), and `1.5728` (step 24).
- **Hosted Multi-LoRA vs. Offline Physics Fallback**:
  - **Cloud LoRA Mode (`remote_lora`)**: Set `KYBER_NARRATOR_BASE_URL`, `KYBER_NARRATOR_API_KEY`, and `KYBER_NARRATOR_MODEL` in `.env` (never committed) to serve the fine-tuned adapter via any OpenAI-compatible `/chat/completions` host.
  - **Offline Deterministic Fallback (`offline_physics`)**: Automatically activates when remote credentials are absent or unreachable—never attempting to load 120B base weights locally—producing a deterministic vetting breakdown grounded strictly in KYBER's 5 physics gates and Pont $\beta$ red-noise factor (`0` NASA catalog flags).
  - **CLI**: `.\.venv\Scripts\python.exe scripts/kyber_narrator.py --star Kepler-10 --candidate 1`

## 🪐 Orbital 3D Tab
The default landing tab (**`🪐 Orbital 3D`**) renders an interactive, 100% offline Three.js r147 3D star-system explorer (`kyber/orbital3d.py`) driven directly by KYBER's fitted outputs and `data/koi_cumulative.csv` stellar densities:
- **Host Star & Planets**: GLSL limb-darkened granulation shader, Kepler's 3rd Law orbital radii, verdict-colored orbits (`#10b981` Planet Candidate, `#f59e0b` Needs Review, `#ef4444` Likely False Positive), and procedural rocky/sub-Neptune/gas-giant textures.
- **Eclipsing Binary Impostors**: Candidates flagged with hard `secondary_eclipse` or `odd_even` gates render as a glowing binary companion star with a crimson warning halo.
- **👁 Observer View (Earth's POV)**: Flies the camera onto the observer line of sight (showing impact parameter $b$ across the stellar disk) synchronized with a live phase-folded light-curve canvas and proportional host-star dimming.
- **Hotspot Pins & Time Controls**: Play/Pause, `1×–100,000×` speed slider, phase scrubber, `⏭ Jump to Next Transit`, clickable physics-gate pins, and `Shift+click` custom pins persisted in `localStorage` with 1-click JSON export.

### FastAPI Web App & 3-Level Offline Navigation (`server.py` + `web/`)
1. **Prefetch NASA Exoplanet Archive Snapshot (once before demo while online)**:
   ```powershell
   .\.venv\Scripts\python.exe scripts/prefetch_archive_tables.py
   ```
   Writes confirmed planet (`pscomppars`) and KOI/TOI candidate tables into `web/public/data/archive_snapshot.json` so all runtime charts and lookups run **100% offline**.
2. **Start the Web App**:
   ```powershell
   .\.venv\Scripts\python.exe -m uvicorn server:app --host 0.0.0.0 --port 8000
   ```
3. **3-Level Hash Routing (`web/app.js`)**:
   - **Level A — Home (`#/`)**: Full-screen Three.js 3D hero, stat rail, Exoplanet Dispatch highlights & false-positive case studies, citizen-science projects, plus top-bar star dropdown and live search box (matches names, spaces like `"Kepler 90"`, KOI/TOI/KIC/TIC catalog IDs, and partial queries).
   - **Level B — Star Page (`#/star/<slug>`)**: Dedicated system page per star featuring the bound Three.js 3D system explorer (with full WebGL geometry/material disposal on switch), NASA Exoplanet Archive-inspired System Overview card & ICET-style interactive Planet Table (column picker, sort, filter, CSV download, collapsible parameter/gate accordions), 4 offline Plotly population plots highlighting this star, scroll-driven per-star Signal Anatomy story, and CTA to Analysis.
   - **Level C — Scoped Analysis Page (`#/star/<slug>/analysis`)**: Dedicated diagnostic workspace scoped strictly to the chosen star across **Vetting Workbench**, filtered **Triage Queue** (+ Full Queue toggle), pre-seeded **Adversarial Stress Lab**, **Model & Proof** (with training-vs-unseen validation status banner), and the 4 highlighted Archive plots.

### 6-Minute Demo Script (Home -> Kepler-90 -> Analysis -> EB-Impostor-1)
1. **Minute 0:00–1:00 — Home (`#/`)**: Open `http://127.0.0.1:8000/`. Highlight the live Kepler-10 3D system (`0.932 KOI PR-AUC`, `40 Stars Cached`, `98.9% Recovery`), **Exoplanet Dispatch**, and click **Search** in the top bar.
2. **Minute 1:00–2:15 — Search `"Kepler 90"` -> Star Page (`#/star/kepler-90`)**: Type `"Kepler 90"` (or `"KOI 351"`) in the top search box and press `Enter`. Show the bound 3D multi-planet explorer, toggle **Compare Solar System**, and scroll into the **System Overview** host card & **ICET Planet Table** (sort by Period, filter, toggle Columns, expand a collapsible planet dossier).
3. **Minute 2:15–3:30 — Population Context & Per-Star Anatomy**: Inspect the **4 Exoplanet Archive Plots** highlighting `KOI-351 / Kepler-90` among 6,477 confirmed worlds (noting mass plots gracefully exclude unmeasured transit-only candidates) and walk through the **4-step Anatomy of Kepler-90's Signals**. Click **"Check the analysis of Kepler-90 →"**.
4. **Minute 3:30–4:45 — Scoped Analysis (`#/star/kepler-90/analysis`)**: Walk through the **Vetting Workbench** (Masked Biweight vs. Naive depth preservation, binned Phase-Folded `batman` fit, Periodogram, Residuals, optional low-opacity Grad-CAM strip), inspect Kepler-90's filtered **Triage Queue** rows, and switch to **Model & Proof** to show the leak-free PR curve and Unseen Generalization banner.
5. **Minute 4:45–6:00 — False-Positive Unmasking (`#/star/eb-impostor-1`)**: Search `"EB-Impostor-1"` (or click its Dispatch case-study card on Home), view the glowing red-halo eclipsing binary companion in 3D, press **👁 Observer View** to watch the Phase `0.5` secondary dip live, and open **Analysis** (`#/star/eb-impostor-1/analysis`) to confirm HARD physics-gate flags reject the binary impostor cleanly.

### How to Demo (Legacy Streamlit Backup on `:8501`)
1. Run the dashboard:
   ```powershell
   .\.venv\Scripts\python.exe -m streamlit run app.py --server.port 8501
   ```
2. On **`🪐 Orbital 3D`**, select **`Kepler-10`**, click **👁 Observer View (Earth's POV)** and watch Kepler-10b cross the stellar disk in lockstep with the bottom light curve.
3. Switch to **`EB-Impostor-1`**, click **👁 Observer View**, and watch the glowing red-halo companion star produce both a primary eclipse and a phase-`0.5` secondary dip.
4. Switch to **`🔭 Vetting Workbench`** or **`📊 Model & Physics Proof`** (star selection stays synced across tabs) to inspect Grad-CAM, SHAP, and KOI benchmarks.
