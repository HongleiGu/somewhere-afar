# Research interests

Edit this list to change what the scout looks for. The `query` lines are arXiv API
search clauses used by `scripts/fetch_candidates.py` (restricted to cs.AI, cs.CL,
cs.LG, cs.LO, cs.SE). `keywords` match Hugging Face daily papers by title/abstract as whole words
(case-insensitive, except keywords containing capitals, which must match exactly).
Leave `keywords` empty to skip Hugging Face matching for a topic.

## agents
query: abs:agent AND (abs:"language model" OR abs:LLM)
keywords: LLM agent, LLM agents, agentic, tool use, tool-use, multi-agent

## reinforcement-learning
query: abs:"reinforcement learning" AND (abs:"language model" OR abs:LLM OR abs:reasoning)
keywords: reinforcement learning, RLHF, RLVR, GRPO, reward model, policy optimization

## formal-verification
query: abs:"formal verification" OR abs:"theorem proving" OR abs:"program verification" OR abs:Lean
keywords: formal verification, theorem proving, theorem prover, Lean 4, Coq, Isabelle, formal specification, program verification

## fact-checking
query: abs:"fact-checking" OR abs:"fact verification" OR abs:"claim verification" OR abs:hallucination
keywords: fact-checking, fact checking, fact verification, claim verification, hallucination, hallucinations, factuality

## world-models
query: abs:"world model" OR abs:"world models"
keywords: world model, world models

## knowledge-graphs
query: abs:"knowledge graph"
keywords: knowledge graph, knowledge graphs

## rag
query: abs:"retrieval-augmented" OR abs:"retrieval augmented" OR abs:RAG
keywords: retrieval-augmented, retrieval augmented, RAG

## llms
query: ti:"large language model" OR ti:"language models"
keywords:
