# PgRoast `pgsql-hackers` Launch Playbook & Readiness Report

Prepared overnight (2026-12-09/10) after reviewing the full PostgresFM Ep 200 transcript with Kirk Wolak, auditing live `https://pgroast.dev` roasts and routes, shipping `v0.5.25`, and running fresh Dark Roasts on open Ready-for-Committer patches.

---

## 1. Pre-Send Morning Decisions for Nik (3 minutes before hitting Send)

Before sending [01-pgsql-hackers-email-primary.txt](01-pgsql-hackers-email-primary.txt) (or [02-pgsql-hackers-email-short.txt](02-pgsql-hackers-email-short.txt)) to `pgsql-hackers@lists.postgresql.org`:

1. **CRITICAL -- Check public model names on `https://pgroast.dev/stats` and `/patch/<id>`:**
   - The `-hackers` email drafts contain **zero** model/vendor names and pass all 4 Backoffice confidentiality & etiquette gates.
   - However, live `public_opinions.models_json` on `pgroast.dev` currently displays:
     - `openai/gpt-6.2-astra:xhigh` (308+ rows)
     - `google/gemini-4-neon:high` / `xhigh` (9 rows)
     - `anthropic/claude-opus-5-5:high` (7 rows)
   - **Action:** Confirm these model strings are public-safe to expose to `pgsql-hackers` readers. If ANY of them are NDA/early-access codenames, tell me and I will run a 10-second display mask on `pgroast.dev` (e.g. `openai/codex:xhigh`, `google/gemini:xhigh`, `anthropic/claude-opus:high`) before you send the email.
2. **Optional `npm publish --access public` (`v0.5.25`):**
   - `v0.5.25` is live on GitHub and `https://pgroast.dev`. Publishing `0.5.25` to npm gives CLI users `--unpublished`, `--patch-ref`, `hackers-reply`, and the fixed verify temp-path/subxact hygiene.
3. **Coordinate with Kirk:**
   - Send Kirk a 2-line preview of `01-pgsql-hackers-email-primary.txt` so he's ready to chime in or test Salma's unpublished patch with `--unpublished --patch-ref <branch>`.

---

## 2. How to Handle Incoming `-hackers` Requests (Kirk's Batch Flow)

When hackers reply in the thread with CommitFest IDs (e.g. `6131`, `7401`, `7494`):

1. Collect the requested CF IDs (deduplicate, cap at 3 per requester if volume spikes).
2. Run Dark Roasts with `--publish` (from `/Users/nik/work/pgroast`):
   ```bash
   for id in 6131 7401 7494; do
     node bin/pgroast.mjs "$id" --backend codex --effort xhigh --level dark --pg-repo /Users/nik/github/postgres --publish
   done
   ```
3. Spot-check the published pages quickly (`https://pgroast.dev/patch/<id>`) to confirm clean build/test results and no silly false positives.
4. Generate a single 72-column plain-text reply for the thread:
   ```bash
   node bin/pgroast.mjs hackers-reply 6131 7401 7494 --out /tmp/hackers-reply.txt
   ```
5. Review `/tmp/hackers-reply.txt` and send **one** consolidated reply in the same `-hackers` thread (preserving `In-Reply-To` / `References`, Reply All). Never spam individual patch threads with raw AI output.

---

## 3. Timing & Positioning Tips for `pgsql-hackers`

- **Best send window:** Tuesday--Thursday morning UTC / US East morning (e.g. 13:00--16:00 UTC) so both European and US committers see it during active review hours. Avoid Friday evening / weekend drops.
- **Why this framing maximizes trust:**
  - **Disarms spam fear in paragraph 2:** explicitly states PgRoast never posts to `pgsql-hackers`, `pgsql-bugs`, or CommitFest.
  - **Proves engineering depth with 4 verified patches:** every single example (`6303`, `5879`, `6898`, `7538`) was audited against its full report and live CommitFest status, with zero unverified crash claims and zero contradictions.
  - **Zero friction to try:** `https://pgroast.dev/<CF_ID>` works directly, zero account needed to read or flag false positives, and our holiday offer spends our own tokens on patches *they* pick.
  - **Honest alpha framing:** openly admits false positives exist and invites blunt calibration rather than claiming "AI committer".

---

## 4. Objection-Handling Playbook (Calm, Non-Defensive Replies)

### Q1: "We don't want AI review slop flooding `pgsql-hackers`."
> Agreed completely -- that is the main reason PgRoast is strictly off-list and has no email-sending code. Nothing is ever posted to `pgsql-hackers`, `pgsql-bugs`, or CommitFest. If an author or reviewer finds something useful on pgroast.dev, they still verify it themselves before writing to the thread.

### Q2: "I looked at CF X and objection #2 is wrong / outdated on v7."
> Thank you -- this is exactly the calibration we need. We will log that as a false positive (and check why it missed v7 or misread the invariant). If you notice a pattern across patches in your subsystem, let us know -- our counter-check pass and subsystem invariants are plain Markdown/prompt rules in the repo that we can tighten.

### Q3: "How is this different from cfbot?"
> cfbot is authoritative for multi-platform build and CI checks. PgRoast sits beside it as an experimental pre-review layer: it checks the patch against 2,547 historical `-hackers` rejections/reverts, runs multi-angle design scrutiny with a counter-check filter, and optionally runs targeted SQL edge-case checks on a throwaway `-Dcassert` server. It is not a replacement for cfbot or human review.

### Q4: "The name 'roast' sounds hostile to new contributors."
> Fair point. The metaphor is coffee roasting (Light / Medium / Dark intensity) -- applying controlled heat early off-list so authors can catch design issues or bitrot privately before burning committer time. There is also a `--self` pre-flight mode that stays 100% local on the author's machine.

### Q5: "How can I trust a verdict if I can't reproduce it?"
> Every Dark Roast includes exact verification details (base commit, `git apply`, `meson compile -Dcassert=true`, test suites run, and SQL cases) plus links to the specific `-hackers` message-IDs it cites. Treat the verdict as a triage index, not an authority -- click the cited message-ID or SQL case and verify directly.

### Q6: "Who pays for this / is this a commercial pitch?"
> The CLI and web app are Apache-2.0 on GitHub (`NikolayS/pgroast`). For this alpha test we are covering compute/tokens on requested patches ourselves. Anyone who wants to run it locally uses their own CLI subscription or API setup; nothing is paywalled on pgroast.dev.

### Q7: "What about unpublished / WIP patches before posting to `-hackers`?"
> You can run locally with `--proposal` / `--self` (never leaves your machine), or if you publish a draft review to share with a co-author, pass `--unpublished --patch-ref <branch>` so pgroast.dev displays a clear "Unpublished / draft patch" banner and does not mix it up with posted CommitFest versions.

### Q8: "Why not integrate with CommitFest directly instead of another website?"
> Long-term, linking off-list pre-review checks from CommitFest (like cfbot) makes much more sense than maintaining a separate site. We built pgroast.dev first to prove whether signal-to-noise is actually high enough to deserve any CommitFest integration.
