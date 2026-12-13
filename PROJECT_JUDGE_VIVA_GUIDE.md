# KYBER — Exoplanet Signal Hunter

## 1. Project in 30 seconds

**KYBER turns a star's brightness record into an explainable planet-candidate decision.**

When a planet crosses in front of a star, it blocks a tiny amount of light. KYBER cleans the noisy brightness record, searches for a dip that repeats at a fixed period, measures the signal, checks whether it looks like a real planet rather than an eclipsing binary, and ranks it for human review.

**One-line pitch:** *KYBER is not just a planet detector; it is a transparent “detect, verify, explain” workbench for Kepler and TESS transit signals.*

## 2. The problem and our solution

| Challenge | KYBER response |
|---|---|
| Star brightness changes because of noise, drift, and starspots. | Transit-safe detrending removes the long trend while protecting possible dips. |
| A dip alone is not enough; eclipsing binaries can look similar. | Five physics-based false-positive checks test the shape, timing, and depth of the dip. |
| A judge or astronomer needs to trust the result quickly. | Every result includes raw, cleaned, folded, fitted, and residual plots, plus human-readable reasons. |
| AI scores can be misleading. | The score is calibrated, explained with SHAP/Grad-CAM, and withheld for insufficient/out-of-domain data. |

## 3. What makes KYBER unique

1. **Transit-safe cleaning, not blind smoothing.** The trend is fitted while predicted transit points are masked. Upward-only clipping removes flares/spikes but deliberately keeps downward dips.
2. **Two complementary detectors.** Fast Box Least Squares (BLS) finds possible repeating box-like dips; Transit Least Squares (TLS) refines the best possibilities using a more realistic transit shape.
3. **Physics gets veto power.** A high AI score cannot override a hard eclipsing-binary warning. This is safer than a black-box-only classifier.
4. **The result is auditable.** A reviewer can see the raw data, cleaned data, phase-folded dip, fitted model, periodogram, residuals, feature explanations, and gate-by-gate verdict.
5. **Honest uncertainty.** Red noise is included through the Pont beta factor; scores are withheld when a short baseline does not contain enough evidence.
6. **Offline demo readiness.** Cached light curves and archive snapshots keep the main demo usable without an internet connection.
7. **A 3D story, tied to data.** The orbital view is derived from fitted candidate parameters and turns an abstract light-curve signal into an understandable system view.

## 4. Pipeline — simple explanation

```text
Kepler/TESS light curve or CSV
        ↓
Clean safely: normalize, mask possible transits, remove trend, remove upward spikes
        ↓
Find periodic dips: BLS shortlist → TLS refinement → batman transit fit
        ↓
Measure: period, depth, duration, SNR, SDE and transit geometry
        ↓
Vetting: 5 physics checks + red-noise uncertainty
        ↓
AI fusion: CNN shape probability + calibrated XGBoost score
        ↓
Ranked triage list: Planet Candidate / Needs Review / Likely False Positive
        ↓
Visual evidence, downloadable report, and plain-English narrator
```

## 5. How we meet the SW-3 expected outcomes

| Required outcome | What KYBER does | Proof visible to judges |
|---|---|---|
| Remove trends/noise without erasing a real transit | Uses masked biweight detrending and upward-only 3-sigma clipping. | Raw curve + fitted trend; cleaned curve; a direct safe-vs-naïve depth comparison. |
| Detect dips using BLS, ML, or both | Uses BLS → TLS → physical `batman` fit, then CNN + XGBoost scoring. | BLS periodogram, recovered period, folded transit, and score. |
| Report accuracy on known stars | Uses grouped held-out KOI evaluation, unseen raw-light-curve validation, and injection–recovery tests. | Model & Proof page. |
| Show raw, cleaned and folded transit curves | Displays all three for every selected candidate. | Vetting Workbench. |
| Give a ranked list with period, depth, duration, confidence, and false-positive warning | Candidate queue exposes those values with score, verdict, and individual physics flags. | Triage Queue and candidate dossier. |

## 6. Models used — what each model does and why

| Component | What it does | Why it is included |
|---|---|---|
| **BLS** | Searches many trial periods for repeated box-shaped dimming. | Very fast first-pass search for transit-like signals. |
| **TLS** | Refines the BLS shortlist with a transit-shaped model. | Real transits have rounded ingress/egress, so TLS reduces crude box-model errors. |
| **batman** | Fits a limb-darkened physical transit curve. | Gives interpretable depth, duration, radius ratio, impact parameter, and model residuals. |
| **1D CNN** | Reads a 201-bin phase-folded transit shape and estimates how planet-like it is. | Shape contains information such as U-shaped versus V-shaped eclipses. |
| **XGBoost + isotonic calibration** | Combines nine measured features into a calibrated 0–100 score. | Produces a more useful ranking than one metric alone; calibration makes the score more meaningful. |
| **SHAP** | Shows which measured features pushed the score up or down. | Makes the ML score explainable. |
| **Grad-CAM** | Highlights parts of the folded curve used by the CNN. | Lets reviewers check whether the CNN focused near the transit. |
| **Physics gates** | Apply astronomy rules before final acceptance. | Stops common false positives that can fool a model. |
| **Fine-tuned LoRA narrator** | Explains already-computed measurements and flags in plain English. | Helps a non-specialist understand the result; it does **not** make the detection decision. |

### The nine live scoring features

`SNR`, `SDE`, `depth (ppm)`, duration consistency, odd/even mismatch, secondary-eclipse significance, flat-bottom fraction, red-noise beta, and CNN probability.

No NASA disposition flags such as `koi_fpflag_*`, `koi_disposition`, or `koi_score` are used as ML input. This prevents the model from learning an answer key instead of learning signal properties.

## 7. False-positive checks — easy viva answer

| Check | Plain-language reason | What a flag means |
|---|---|---|
| **Odd/even depth** | A planet should block almost the same amount of light each orbit. | Alternating depths often indicate the primary and secondary eclipses of two stars. |
| **Secondary eclipse** | A planet transit should not usually have a large second dip at phase 0.5. | A second dip is strong evidence for an eclipsing binary. |
| **Duration consistency** | Transit duration should agree with the orbital period and star density. | An impossible duration suggests a blend, binary, or wrong period. |
| **V-shape check** | Planet transits are commonly flat-bottomed/U-shaped; grazing stellar eclipses are V-shaped. | A V-shape is a warning, not automatic proof of a false positive. |
| **Period alias check** | The true period should be stronger than simple multiples/fractions. | A competing P/2, 2P, or 3P signal means the period needs review. |

**Decision rule:** any hard flag gives **Likely False Positive**. With no hard flags, a calibrated score of at least 80 and no soft flags gives **Planet Candidate**; otherwise it is **Needs Review**.

## 8. Dataset and evaluation facts

### Light-curve and catalog data

- **Sources:** Kepler and TESS light curves, cached locally for the demo; NASA KOI/TOI/archive tables provide known outcomes and population context.
- **Live ML fusion set:** 1,790 training samples from 50 real stars, combined with measured/synthetic examples.
- **KOI catalog benchmark:** 7,587 rows total; 6,041 train and 1,546 grouped hold-out test rows; 5,312 unique train stars and 1,329 unique test stars.
- **Leakage control:** train/test split is by star (`kepid`), so observations from the same star do not appear on both sides.
- **Hold-out confirmed-planet rate:** 38.0%; this is why PR-AUC is reported rather than only accuracy.
- **Synthetic injection–recovery:** 10 × 10 grid of depths 100–5,000 ppm and periods 1–30 days, injected into data to test whether the pipeline recovers a known signal.

### Results to state accurately

- Held-out KOI: **PR-AUC 0.9319**, precision **85.3%**, recall **90.8%**.
- Injection recovery: **98.9%** for cells with SNR ≥ 7.1; **95.0%** overall.
- Unseen raw light curves: Kepler PR-AUC **0.9234**; TESS single-sector PR-AUC **0.5636**.

### Important honest caveat

Single TESS sectors are short. Long-period or shallow planets may show fewer than three transits, so recall is lower there. KYBER labels such cases **Insufficient Evidence** instead of pretending a weak observation proves “no planet.” This is responsible scientific behavior.

## 9. LoRA narrator — how it was trained

### What the LoRA is for

The LoRA generates a short astrophysics explanation after the numerical pipeline has completed. It receives measured observables and gate outcomes, then explains why the candidate is supported, needs review, or is likely false positive. It is never allowed to replace the numerical pipeline or override a hard physics flag.

### Training data

- Local seed file: 30 labelled instruction examples (19 confirmed, 11 false-positive) generated from KYBER candidates with known labels.
- Each row has a **prompt**, **completion**, and **label**. Prompts include star/mission context, period, depth, duration, and all five vetting measurements. Completions must give a concise classification grounded in those measurements.
- NASA ground-truth disposition is used only to create the label/completion. It is not put into the narrator prompt as an answer clue.
- Adaptation recipe: prompt rephrasing, reasoning-trace generation, and deduplication. The configured expansion plan was 820 similar rows + 180 domain rows, targeting about 1,030 instruction rows for training.

### Fine-tuning configuration

- Base model: `togethercomputer/gpt-oss-120b-bf16`
- Method: PEFT LoRA 0.15.1
- LoRA rank: **r = 4**
- LoRA alpha: **8**
- Dropout: **0.0**
- Target modules: **`q_proj`, `v_proj`**
- Training: **1 epoch**, **24 optimizer steps**, batch size **1**
- Learning-rate schedule: cosine, **5e-5 → 5.21e-6**
- Training loss: **2.7108 → 1.6700**; evaluation loss: **2.0325 → 1.5728**

### Feasibility design

The 120B base model is hosted remotely only when credentials are configured. When offline or unavailable, KYBER uses a deterministic physics-based fallback explanation. This avoids attempting to load an impractically large model on a hackathon laptop and keeps the demo reliable.

## 10. Website guide: pages, graphs, and why they exist

### A. Home page — “What is KYBER?”

| Item | Why it is there |
|---|---|
| 3D orbital hero | Quickly explains what a transit represents and makes the project approachable. |
| Project metrics/stat rail | Gives judges immediate evidence of scope: cached stars, benchmark score, and recovery rate. |
| Discovery and false-positive stories | Demonstrates that the app can both find a signal and reject an impostor. |
| Search by star / KOI / TOI / KIC / TIC | Lets a judge jump directly to a known target. |

### B. Star page — “What do we know about this system?”

| Graph / component | What it shows | Why it matters |
|---|---|---|
| Interactive 3D system | Fitted orbit sizes, candidate status, and binary warning if relevant. | Makes the numerical result intuitive. |
| System overview + sortable planet table | Period, depth, duration, radius, score, and flags. | A compact, ranked scientific summary. |
| Radius vs mass (log–log) | Where confirmed planets lie by physical size and mass. | Adds physical context; highlights the selected system if mass exists. |
| Cumulative discoveries by year | Growth of discoveries split by method. | Shows the mission context and role of transit surveys. |
| Candidate radius vs period (log–log) | Kepler/TESS confirmed, candidate, and false-positive populations. | Shows whether a candidate lies in a common or unusual region. |
| Mass vs period (log–log) | Orbital-period and mass context. | Explains that transit discoveries often lack mass measurements. |
| Signal Anatomy story | Step-by-step raw → cleaned → periodogram → folded result. | Teaches judges what the pipeline did without requiring astronomy background. |

### C. Analysis: Vetting Workbench — “Why should we trust this one candidate?”

| Graph / component | Why it is there |
|---|---|
| Raw light curve + masked trend | Proves the original data and shows the trend removed. |
| Detrended safe-vs-naïve curve | Demonstrates that cleaning did not flatten a real transit. |
| Phase-folded transit + `batman` fit | Stacks repeated events so the tiny dip becomes visible and measurable. |
| BLS periodogram | Shows that the reported period is a data-driven peak, not a chosen number. |
| Fit residuals + odd/even comparison | Reveals mismatch or leftover structure that a simple fit may hide. |
| Score gauge | Shows the calibrated ranking value, not merely “AI says yes.” |
| SHAP bars and optional Grad-CAM strip | Explains why the model scored the signal as it did and where it looked. |
| Five gate cards | Gives the exact reason for a false-positive flag or pass. |
| AI Vetting Narrator | Converts measurements into a concise, reviewer-friendly explanation. |

### D. Analysis: Triage Queue — “What should we inspect first?”

| Component | Why it is there |
|---|---|
| Filterable, sortable candidate table | Turns many signals into an actionable review queue. |
| Score, verdict, period, depth, duration, and NASA comparison | Supports prioritization and lets judges audit agreement with known outcomes. |
| CSV export | Enables follow-up analysis outside the dashboard. |

### E. Analysis: Adversarial Stress Lab — “Does it survive difficult conditions?”

| Graph / component | Why it is there |
|---|---|
| Injected raw curve | Shows the deliberately difficult/noisy test condition. |
| Recovered folded curve | Shows whether the pipeline still retrieves the injected periodic signal. |
| Depth/period/noise controls | Demonstrates sensitivity and failure boundaries instead of hiding them. |

### F. Analysis: Model & Proof — “What evidence supports the performance claim?”

| Graph / component | Why it is there |
|---|---|
| Precision–recall curve | Better than raw accuracy when planet/false-positive classes are imbalanced. |
| Confusion-matrix heatmap | Shows actual correct and incorrect classifications. |
| Injection–recovery heatmap | Shows performance across depth and period, not one cherry-picked test. |
| Kepler vs TESS grouped bars | Transparently compares performance across missions. |
| False-positive rejection bars | Shows how well impostor categories are rejected. |
| Probability calibration curve | Checks whether a stated confidence matches observed outcomes. |
| Ablation table | Shows the value of combining physics and ML rather than claiming one model solved everything. |

## 11. Feasibility

### Technical feasibility

- Built with practical Python astronomy libraries: `lightkurve`, `astropy`, `wotan`, `transitleastsquares`, and `batman`.
- FastAPI backend + browser dashboard; CSV upload supports new light curves.
- BLS shortlisting reduces the expensive TLS search to a few promising periods.
- Cached data, models, and archive snapshot support offline use.
- The detector, vetting, scoring, and narrator are separate modules, so each can be tested or upgraded independently.

### Scientific feasibility

- It uses methods standard in transit searches: detrending, periodic search, phase folding, model fit, injection–recovery, and false-positive vetting.
- It reports uncertainty and limits instead of calling every dip a planet.
- It produces **candidates**, not confirmed planets. Confirmation still needs follow-up observations such as radial velocity, imaging, or further transit monitoring.

## 12. Likely viva questions and strong short answers

### Q1. What exactly does KYBER solve?
It converts a noisy stellar light curve into a ranked, explainable transit-candidate list. For every candidate it reports period, depth, duration, confidence, and false-positive evidence.

### Q2. Why not just use a machine-learning model?
ML can learn useful shapes, but it can also be overconfident. We use ML for ranking, then give astronomy-based hard vetoes priority. A significant secondary eclipse or odd/even mismatch is physically more important than a black-box score.

### Q3. How do you make sure cleaning does not remove the planet transit?
After an initial signal estimate, we mask a window around predicted transits while fitting the long-term trend. We also clip only upward outliers, so downward transit dips are preserved. The UI compares this with naïve smoothing.

### Q4. Why BLS and TLS both?
BLS is fast and locates candidate periods. TLS is more physically realistic but slower. Using BLS to shortlist and TLS to refine gives both speed and quality.

### Q5. What is phase folding?
We stack all observations at the same position in a candidate's orbit. Random noise averages out, while a real recurring transit becomes much clearer.

### Q6. How do you identify eclipsing binaries?
We test for alternating odd/even eclipse depths, a secondary eclipse halfway through the orbit, V-shaped geometry, inconsistent duration, and competing harmonic periods.

### Q7. What does the confidence score mean?
It is a calibrated ranking score from measured signal features and the CNN shape score. It is not proof that the object is a planet, which is why the interface also shows physics flags and uncertainty.

### Q8. How did you avoid data leakage?
The KOI benchmark split is grouped by star. NASA disposition flags are excluded from model features. A star used for testing is not also used for training or threshold tuning.

### Q9. Why use PR-AUC rather than only accuracy?
Planet classification is imbalanced. A model can look accurate by mostly predicting the common class. PR-AUC focuses on precision and recall for the positive planet class.

### Q10. Why is TESS performance lower than Kepler performance?
Many TESS targets have only a single short observing sector. Long-period planets may have too few transits to establish repetition. KYBER reports insufficient evidence rather than a false certainty.

### Q11. What is the role of the LoRA model?
It explains the already-calculated scientific evidence in simple language. It does not detect planets, assign the authoritative score, or override a physics gate.

### Q12. Why use LoRA instead of training a full LLM?
LoRA updates a small set of low-rank adapter weights instead of all base-model weights. It is much cheaper and practical for specialized explanatory behavior.

### Q13. Can this confirm an exoplanet discovery?
No. It prioritizes and vets **candidates**. Formal confirmation requires independent follow-up such as radial-velocity measurements, imaging, centroid checks, or additional transit observations.

### Q14. What is your most convincing demo flow?
Start with a known planet such as Kepler-10 to show preserved depth and a clean folded transit. Then open EB-Impostor-1 to show the secondary eclipse/false-positive gate. Finish on Model & Proof for the benchmark and injection-recovery evidence.

## 13. Closing statement for judges

“KYBER combines the speed of automated detection with the caution of scientific vetting. It does not simply say that a dip looks like a planet; it shows the evidence, tests the common impostors, reports what it cannot know, and gives a reviewer a fast path from raw telescope data to a defensible follow-up decision.”

## 14. Code map for technical questions

| Area | Main files |
|---|---|
| Data ingest | `kyber/ingest.py` |
| Safe cleaning | `kyber/clean.py` |
| BLS/TLS/physical fitting | `kyber/detect.py` |
| False-positive vetting | `kyber/vet.py` |
| CNN, XGBoost, calibration, SHAP | `kyber/model.py` |
| API/pipeline orchestration | `server.py` |
| Web dashboard and plots | `web/app.js` |
| LoRA narrator runtime | `scripts/kyber_narrator.py` |
| LoRA dataset export | `scripts/export_and_upload_adaption.py` |
| LoRA adaptation/training workflow | `scripts/run_adaption_pipeline.py` |
| Benchmark runner | `scripts/run_benchmarks.py` |
