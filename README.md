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

## 🪐 Orbital 3D Tab
The default landing tab (**`🪐 Orbital 3D`**) renders an interactive, 100% offline Three.js r147 3D star-system explorer (`kyber/orbital3d.py`) driven directly by KYBER's fitted outputs and `data/koi_cumulative.csv` stellar densities:
- **Host Star & Planets**: GLSL limb-darkened granulation shader, Kepler's 3rd Law orbital radii, verdict-colored orbits (`#10b981` Planet Candidate, `#f59e0b` Needs Review, `#ef4444` Likely False Positive), and procedural rocky/sub-Neptune/gas-giant textures.
- **Eclipsing Binary Impostors**: Candidates flagged with hard `secondary_eclipse` or `odd_even` gates render as a glowing binary companion star with a crimson warning halo.
- **👁 Observer View (Earth's POV)**: Flies the camera onto the observer line of sight (showing impact parameter $b$ across the stellar disk) synchronized with a live phase-folded light-curve canvas and proportional host-star dimming.
- **Hotspot Pins & Time Controls**: Play/Pause, `1×–100,000×` speed slider, phase scrubber, `⏭ Jump to Next Transit`, clickable physics-gate pins, and `Shift+click` custom pins persisted in `localStorage` with 1-click JSON export.

### How to Demo
1. Run the dashboard:
   ```powershell
   .\.venv\Scripts\python.exe -m streamlit run app.py --server.port 8501
   ```
2. On **`🪐 Orbital 3D`**, select **`Kepler-10`**, click **👁 Observer View (Earth's POV)** and watch Kepler-10b cross the stellar disk in lockstep with the bottom light curve.
3. Switch to **`EB-Impostor-1`**, click **👁 Observer View**, and watch the glowing red-halo companion star produce both a primary eclipse and a phase-`0.5` secondary dip.
4. Switch to **`🔭 Vetting Workbench`** or **`📊 Model & Physics Proof`** (star selection stays synced across tabs) to inspect Grad-CAM, SHAP, and KOI benchmarks.
