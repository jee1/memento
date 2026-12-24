# Formulas for Search Ranking and Memory Decay

## 1) Final Ranking Score

$$S = \alpha \cdot \text{relevance} + \beta \cdot \text{recency} + \gamma \cdot \text{importance}$$

> The $\delta \cdot \text{usage}$ and $\varepsilon \cdot \text{duplication\_penalty}$ terms this document first defined had no effect on ranking and were removed from the search score in #1694. Sections 5 and 6 are design history and do not exist in the search code. The usage in the forgetting score (section 7) is separate.

**Default coefficients (M1 recommended)**: $\alpha=0.50$, $\beta=0.20$, $\gamma=0.20$

**Meaning**: For candidate m, boost relevance, recency, and importance.

**Practical tip**: Start with the above default values → adjust $\alpha$, $\beta$ through A/B testing.

## 2) Relevance Composition

$$\text{relevance} = w_e \cdot \text{sim}_e + w_k \cdot \text{bm25\_norm} + w_t \cdot \text{tag\_match} + w_p \cdot \text{title\_hit}$$

**Default weights (M1)**: $w_e=0.60$, $w_k=0.30$, $w_t=0.05$, $w_p=0.05$

### (1) Embedding Similarity (Cosine)

$$\text{sim}_e = \max(0, \cos(\mathbf{E}(q), \mathbf{E}(m)))$$

$\mathbf{E}(x)$ is the embedding function. Clamp cosine values to 0 if negative to prevent negative scores.

### (2) Keyword (BM25 Normalization)

$$\text{bm25\_norm} = \frac{\text{BM25}}{\text{BM25} + k_{\text{norm}}}$$

Recommended $k_{\text{norm}}=2.0$. Maps any query to [0,1] for easy combination with other features.

### (3) Tag Matching (Jaccard Similarity)

$$\text{tag\_match} = \frac{|T_q \cap T_m|}{|T_q \cup T_m|}$$

Overlap between query tags ($T_q$) and document tags ($T_m$). Actively using tags significantly improves search quality.

### (4) Title Match (Exact·Prefix·N-gram Addition)

$$\text{title\_hit} = I_{\text{exact}} \cdot 1.0 + I_{\text{prefix}} \cdot 0.5 + I_{\text{ngram}} \cdot 0.2$$

$I_*$ is 1 when condition is met, 0 otherwise. Fine-tuning section.

### Candidate Generation Tips (2-stage search recommended)

Stage 1 (ANN): Top $N_e$ embeddings, Stage 2 (BM25): Top $N_k$ keywords → Create union as candidate set and re-rank with above relevance.

## 3) Recency = Half-life Based Exponential Decay

$$\text{recency} = \exp\left(-\frac{\ln(2) \cdot \text{age\_days}}{\text{half\_life}(\text{type})}\right)$$

- $\text{half\_life}(\text{working})=2$
- $\text{half\_life}(\text{episodic})=30$ 
- $\text{half\_life}(\text{semantic})=180$ (unit: days)

**Meaning**: Different half-lives for each memory type so working memory fades quickly while semantic memory lasts long.

**Tuning**: Shorter half_life for fast domains (e.g., issue response notes), longer for knowledge bases.

## 4) Importance = User Weight + System Weight

$$\text{importance} = \text{clamp}(\text{imp\_user} + 0.20 \cdot \text{pinned} + \text{type\_boost}, 0, 1)$$

- $\text{imp\_user} \in [0,1]$: User-provided importance when storing (default 0.5)
- $\text{pinned} \in \{0,1\}$: 1 when pinned (protected from forgetting·decay)
- $\text{type\_boost}$: semantic=+0.10, episodic=0.00, working=−0.05 (example)
- $\text{clamp}(a,0,1)$: Clamp to 0~1 range

**Tip**: Instead of using imp_user directly, add project-specific policies (e.g., project:accounting +0.05).

## 5) Usage = Normalization of Log-scale Aggregation

$$\text{usage\_raw} = \log(1 + \text{view\_cnt}) + 2 \cdot \log(1 + \text{cite\_cnt}) + 0.5 \cdot \log(1 + \text{edit\_cnt})$$

$$\text{usage} = \frac{\text{usage\_raw} - \text{min\_batch}}{\text{max\_batch} - \text{min\_batch} + \varepsilon}$$

$\text{cite\_cnt}$ (reuse/citation) has highest weight. $\varepsilon$ is small value like $1e-6$.

**Reason for batch normalization**: Reduces absolute value deviation per document to ensure stable scale per query·session.

## 6) Duplication Penalty = MMR-style Diversity Control

$$\text{duplication\_penalty} = \max_{j \in R} \text{sim}_e(m, j)$$

$R$: Set of items already selected in current result list

**Interpretation**: Give penalty as the degree of similarity between new candidate m and most similar existing selected result.

If result diversity is insufficient, use MMR post-processing below.

### MMR Post-processing (Optional)

$$\text{MMR}(m) = \lambda \cdot S(m) - (1 - \lambda) \cdot \max_{j \in R} \text{sim}_e(m, j)$$

Recommended $\lambda=0.8$. When extracting final Top-K, add diversity term on top of S score.

## 7) Forgetting (garbage collection)·Reminder (spaced review)

Forgetting includes not just "deletion" but also "re-exposure (review)". Using score-based deletion risk and review schedule together is most stable.

### 7.1 Deletion Risk (ForgetScore)

$$\text{ForgetScore} = u_1 \cdot (1 - \text{recency}) + u_2 \cdot (1 - \text{usage}) + u_3 \cdot \text{dup\_ratio} - u_4 \cdot \text{importance} - u_5 \cdot \text{pinned}$$

**Default coefficients (M1)**: $u_1=0.35$, $u_2=0.25$, $u_3=0.20$, $u_4=0.15$, $u_5=0.30$

$\text{usage}$: $\max(e^{-d/30}, \min(1, \ln(1 + \text{recall\_count}) / 10))$. $d$ is the number of days since the memory was last used, and $\text{recall\_count}$ is how many times it appeared in recall (`meta_memory_stats`). `memory_injection` records no verdict and only updates the last-used time. The last-used time is $\max(\text{last\_recalled\_at}, \text{created\_at}, \text{recording start})$. The recording start is the later of the earliest `created_at` in `meta_memory_stats` and the time migration 067 (`recall-use-recording-start`) was applied, or now when neither exists. Time before stats collection began is not counted as unused (#1751). The `view_cnt`, `cite_cnt` and `edit_cnt` of section 5 had no writer and were removed from the forget score.

$\text{dup\_ratio}$: a fixed value per type. episodic 0.57, semantic 0.39, procedural 0.04, working 0.01 (each type's share of the production DB in 2026-11). Recounting the share on every cleanup made semantic scores rise as episodic rows were deleted, so knowledge memories were deleted in a cascade (#1749).

**Interpretation**: Easier to delete when old ($1-\text{recency}↑$), unused ($1-\text{usage}↑$), and of a type that piles up ($\text{dup\_ratio}↑$). Protect important or pinned items.

### Deletion Policy (Example)

- **Soft deletion candidates**: working memory is deleted once $\text{age\_days} \geq \text{TTL}_{\text{soft}}$, whatever its score (#1743). Other types need $\text{idle\_days} \geq \text{TTL}_{\text{soft}}(\text{type})$ AND $\text{ForgetScore} \geq \theta_{\text{soft}}$, where $\text{idle\_days}$ is the number of days since the memory was last used (#1751). Pinned memories and memories tagged `user-directive` are never candidates (#1749). An episodic memory that a live semantic memory points to with `extracted_from` (the source of a summary) is not a candidate either; it becomes one again once every such summary is soft-deleted or gone. A superseded (`superseded_by`) summary counts as live until it is deleted (#2162). One cleanup run soft-deletes at most `FORGETTING_MAX_SOFT_DELETES_PER_RUN` (default 100) non-working memories, highest forget score first, and reports the rest in `summary.remainingCandidates`. Later runs delete them (#2000).
- **Hard deletion**: not score-based. Only rows soft-deleted longer than `SOFT_DELETE_GRACE_PERIOD_DAYS` (default 30 days) are permanently deleted (#1389).

**Current values**:
- $\theta_{\text{soft}}=0.6$
- $\text{TTL}_{\text{soft}}$: working 2, episodic 30, procedural 90, semantic 180 (days)

### 7.2 Spaced Review Schedule

> Not implemented: removed in #1743. The cleanup job's review step only reset `last_accessed` to now instead of issuing reminders, so no forget score reached the soft-delete threshold. The formulas below stay as a design record.

$$p_{\text{recall}}(t) = \exp\left(-\frac{t}{\tau}\right)$$

$$\tau_{\text{next}} = \tau_{\text{prev}} \cdot (1 + a_1 \cdot \text{importance} + a_2 \cdot \text{usage} + a_3 \cdot \text{feedback\_helpful} - a_4 \cdot \text{feedback\_bad})$$

**Recommended coefficients**: $a_1=0.6$, $a_2=0.4$, $a_3=0.5$, $a_4=0.7$

**Meaning**: Memories that are important, frequently used, and marked as helpful have **increased memory half-life ($\tau$)** so review cycle becomes longer.

**Scheduling condition (example)**: Set next review time when $p_{\text{recall}}(t) \leq 0.7$ to issue reminder cards.

### Simple Preset (Light version instead of complex SM-2)

After first storage: 1 day, 6 days, then $\text{interval\_next} = \lceil \text{interval\_prev} \cdot (1 + 0.5 \cdot \text{importance} + 0.3 \cdot \text{usage}) \rceil$

## 8) Candidate Generation, Re-ranking, Diversification Pipeline (Recommended)

### CandidateGen
$$C = \text{TopN}_e(\text{ANN by sim}_e) \cup \text{TopN}_k(\text{BM25})$$
(Recommended $N_e=50$, $N_k=50$)

### Feature Compute
Calculate relevance, recency, importance for each $m \in C$

### Primary Score
$$S(m) = \alpha \cdot \text{relevance} + \beta \cdot \text{recency} + \gamma \cdot \text{importance}$$

### Diversification (Optional)
Apply MMR greedily to generate Top-K

### Thresholding
Keep only $S(m) \geq \theta_{\text{keep}}$ (e.g., $\theta_{\text{keep}}=0.35$)

## 9) Normalization and Calibration

Maintaining [0,1] scale for all partial scores makes combination easy. Recommend batch normalization for features with high variance per batch.

$$x_{\text{norm}} = \frac{x - \text{min\_batch}}{\text{max\_batch} - \text{min\_batch} + \varepsilon}$$

Example: Apply to bm25_norm

**Advantage**: Reduces query bias and collection deviation to increase score stability↑

## 10) M1 Default Parameter Table (Summary)

| Item | Value |
|------|-------|
| **Final formula** | $\alpha=0.50$, $\beta=0.20$, $\gamma=0.20$ |
| **relevance weights** | $w_e=0.60$, $w_k=0.30$, $w_t=0.05$, $w_p=0.05$ |
| **recency** | $\text{half\_life}(\text{working})=2$, $\text{episodic}=30$, $\text{semantic}=180$ |
| **importance** | $\text{pinned}=+0.20$, $\text{type\_boost}(\text{semantic}=+0.10, \text{working}=-0.05)$ |
| **forgetting** | $\theta_{\text{soft}}=0.6$, $\theta_{\text{hard}}=0.8$, TTL_soft/hard see table above |
| **review** | $p_{\text{recall}}(t)=\exp(-t/\tau)$, first 1day→6days→variable multiplier |

Implementing this way can be used immediately in **M1 (personal use)**, and only coefficient re-tuning is needed when going to M2/M3.
