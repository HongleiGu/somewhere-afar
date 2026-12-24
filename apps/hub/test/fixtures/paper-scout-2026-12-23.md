# Paper scout — 2026-12-23

## Papers
1. **Averaging, Not Adding: A Second Relevant Passage Can Lower an LLM Reader's Odds** — 2612.36181 · rag
   Highlight: Retrieval metrics like recall and nDCG assume adding a relevant passage never hurts, yet for the LLM reader a second relevant passage can replace useful filler and lower the odds of a correct answer. Directly challenges how RAG evidence lists are scored.
   Limitation: Controlled setup on NQ and TriviaQA only; no evidence yet on open-ended generation or many-passage contexts.
   https://arxiv.org/abs/2612.36181

2. **Basil 1B: Building a Reasoning Diffusion Language Model with Resource-Efficient Training** — 2612.37545 · reinforcement-learning
   Highlight: A 1B block-diffusion LM trained from scratch (~89B tokens, 1,500 H200-hours) targeting math, code and science, with RL folded into the same pipeline. A compute-transparent reference point for diffusion LMs.
   Limitation: Small scale and self-reported comparisons; unclear whether gains survive at matched compute against autoregressive baselines.
   https://arxiv.org/abs/2612.37545

3. **Do as SIMON Says: Agentic Self-Improving Motion Synthesis for Humanoid Robots** — 2612.35514 · agents
   Highlight: A coding agent writes 50 Hz whole-body motion programs, a physical verifier diagnoses failures, and verified reflections are distilled into context with zero weight updates; 98.4% of 1,856 simulated scenes, plus real-robot transfer.
   Limitation: Depends on a bespoke odometry-aware tracker and disclosed low-level control; comparisons to learned policies are not apples-to-apples.
   https://arxiv.org/abs/2612.35514

4. **Machine-Checked Type I Error Control: Bounding Decision Uncertainty in Adaptive Clinical Trial Designs** — 2612.36078 · formal-verification
   Highlight: AdaptCert formalizes adaptive clinical-trial theory in Lean 4 and builds adaptcert-check to validate protocol descriptions against theorem conditions; machine-checked counterexamples expose ways error rates inflate.
   Limitation: Only 16 of 3,143 screened protocols encoded (5 certified directly), and certificates still rest on modeling assumptions outside Lean.
   https://arxiv.org/abs/2612.36078

5. **VoxWM: A Self-Evolving Voxel World Model** — 2612.37697 · world-models
   Highlight: Decouples memory, physics and appearance through an unbounded explicit global voxel map as the sole cross-frame state, aiming at persistent, editable interactive worlds without visual drift.
   Limitation: Explicit voxel state grows with scene volume, and the abstract reports no head-to-head numbers against video-diffusion baselines.
   https://arxiv.org/abs/2612.37697

## Directions
1. **Redundancy-aware reranking: rank passages by their marginal effect on the reader's answer odds, not similarity.**
   Builds on: 1
   Feasibility: high — reuse the NQ/TriviaQA protocol and a small open reader; no training required.
   Novelty: partly done by "Less is More for RAG" (2026, generator-aligned information-gain pruning) and Vendi-RAG (2026).

2. **Machine-checked retrieval monotonicity: formalize when adding a relevant passage cannot lower reader accuracy, and certificate-check RAG pipelines.**
   Builds on: 1, 4
   Feasibility: medium — needs a formal reader model plus Lean proofs and a small emprical check.
   Novelty: no close prior work found — nearest hits are generic formal-verification/RAG papers, not retrieval monotonicity.

3. **Verifier-grounded recursive self-improvement for Lean tactic synthesis: agent writes proofs, Lean rejects, verified reflections distilled into context with no weight updates.**
   Builds on: 3, 4
   Feasibility: medium — Lean 4 + Mathlib and existing proof benchmarks; no training compute.
   Novelty: partly done by "Second-Order Problem Solving for Recursive Self-Improvement in Formal Verification" (2026) and Hilbert (ICLR 2026).
