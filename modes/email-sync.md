# Mode: email-sync — Email-Based Status Tracker

Scan Gmail for emails from tracked companies, classify each thread as
rejection / interview / offer / ghosted, and propose status updates to
`data/applications.md`. Show a clear diff before writing anything.

---

## Inputs

| File | Usage |
|------|-------|
| `data/applications.md` | Source of active applications + dates |
| `config/profile.yml` | Candidate name (for greeting detection) |
| Gmail MCP (`search_threads`, `get_thread`) | Live email data |

---

## Step 1 — Load Active Applications

Read `data/applications.md`. Extract every row whose **Status** column is one of:

| Status | Why check |
|--------|-----------|
| `Applied` | May have received rejection, interview invite, or silence |
| `Responded` | Company replied — may have escalated to interview or rejected |
| `Interview` | May have received offer, rejection, or next-round invite |

**Skip:** `Evaluated`, `Offer`, `Rejected`, `Discarded`, `SKIP`
(already terminal or not yet applied)

For each active application extract:
- `num` — row number (e.g. 042)
- `company` — e.g. "Stripe"
- `role` — e.g. "Product Manager"
- `date` — application date in `YYYY-MM-DD` (use as `after:` bound)
- `status` — current status

---

## Step 2 — Build Gmail Queries

For each company derive a search query. Use **two strategies in parallel**:

### Strategy A — Domain-based FROM search
Guess the email domain from the company name:
```
{company name lowercase, spaces→nothing}.com
```
Examples: `Stripe` → `stripe.com`, `Mistral AI` → `mistral.ai`,
`Y Combinator` → `ycombinator.com`, `Cohere` → `cohere.com`

Query:
```
from:(*@{domain}) after:{YYYY/MM/DD}
```

### Strategy B — Subject/body keyword search (fallback + complement)
```
"{company name}" after:{YYYY/MM/DD} (interview OR "not moving forward" OR "unfortunately" OR rejected OR offer OR "next steps" OR "hiring team" OR "application")
```

Run Strategy A first. If it returns 0 results, run Strategy B.
If Strategy A returns results, also run Strategy B and merge (dedup by thread ID).

Use `pageSize: 20` per query — that's enough for a job search context.

---

## Step 3 — Classify Each Thread

For threads that return results, call `get_thread` with `messageFormat: FULL_CONTENT`
and read the most recent message(s) in the thread.

Classify using these signals. **Read the full message body** — snippets miss key phrases.

### 🔴 Rejection

Any of these (case-insensitive) → `Rejected`:

```
"unfortunately"
"we will not be moving forward"
"we won't be moving forward"
"not moving forward"
"decided not to proceed"
"decided to move forward with other candidates"
"we have decided to pursue other candidates"
"we won't be proceeding"
"we have chosen to move forward with another candidate"
"position has been filled"
"we're unable to move forward"
"we are unable to move forward"
"not selected"
"not a fit"
"doesn't align"
"no longer being considered"
"regret to inform"
"we've decided to go in a different direction"
"direction at this time"
```

**Multi-language rejections (DACH / EU):**
```
"leider"  (German: unfortunately)
"haben wir uns entschieden"  (we have decided)
"nicht weiterverfolgen"  (not pursue further)
"anderen Kandidaten"  (other candidates)
"malheureusement"  (French: unfortunately)
"ne retenons pas"  (we are not retaining)
"nous avons décidé"  (we have decided)
```

### 🟡 Interview / Next Steps

Any of these → `Interview`:

```
"schedule an interview"
"schedule a call"
"schedule a time"
"book a slot"
"Calendly"
"cal.com"
"would love to chat"
"meet with"
"speak with"
"hiring manager"
"technical screen"
"technical interview"
"take-home"
"case study"
"next round"
"next steps"
"moving you forward"
"we'd like to move forward"
"we would like to invite you"
"invite you to interview"
"we're excited to"
```

**German/French interview signals:**
```
"Vorstellungsgespräch"  (interview)
"Kennenlerngespräch"  (get-to-know call)
"Telefoninterview"  (phone interview)
"entretien"  (French: interview)
"nous aimerions vous rencontrer"  (we'd like to meet you)
```

### 🟢 Offer

```
"offer letter"
"extend an offer"
"pleased to offer"
"we are happy to offer"
"compensation package"
"start date"
"formal offer"
"welcome you to the team"
"Vertragsangebot"  (German: contract offer)
"proposition d'embauche"  (French: job offer)
```

### ⚪ Ignore (no status change)

These are acknowledgements with no signal — do NOT change status:
```
"thank you for applying"
"we have received your application"
"application received"
"we are reviewing"
"will be in touch"
"your application is under review"
"reviewing applications"
"Bewerbung erhalten"  (German: application received)
```

### 🕳️ Ghost / No Reply

If `status == Applied` AND the application date is **> 21 days ago** AND no email found
at all → flag as potentially ghosted (do NOT auto-update, just flag for user review).

---

## Step 4 — Present the Diff

Before changing anything, show a clear summary:

```
Email Sync — {today's date}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Checked {N} active applications via Gmail

PROPOSED CHANGES ({N}):

  #042  Stripe          Product Manager      Applied  →  Rejected
        📧 "We've decided to move forward with other candidates" (Apr 28)

  #037  Cohere          Solutions Engineer   Applied  →  Interview
        📧 "We'd love to schedule a technical screen" (Apr 29)

  #031  Mistral AI      ML Engineer          Interview →  Offer
        📧 "We're excited to extend a formal offer" (Apr 27)

NO CHANGE ({N}):
  #044  Anthropic       PM AI                Applied   (no relevant emails found)
  #039  OpenAI          AI Engineer          Applied   (only acknowledgement email found)

FLAGGED ({N}):
  #029  Hugging Face    Research Eng.        Applied   (28 days, no reply — consider closing)

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Confirm to apply these {N} changes? (yes / edit / skip)
```

**Rules for presenting:**
- Show the triggering email snippet (first 80 chars of the key sentence)
- Show the email date
- For ghosted flags, show days since application
- Always separate confirmed changes from no-change from flagged

---

## Step 5 — Apply Updates

After user confirms (or says "yes" / "apply" / "go ahead"):

For each proposed change, edit `data/applications.md` directly:
1. Find the row by `#` number
2. Update the **Status** column to the new canonical state
3. Optionally append to **Notes**: `"Email: {signal phrase} ({date})"`

**Use only canonical states from `templates/states.yml`:**
- `Rejected` — received rejection email
- `Interview` — received interview invite
- `Offer` — received offer

**NEVER** write status as "Rejection" / "Interview Invite" / etc. Only canonical names.

If the user says **"edit"**, show each change one at a time and let them approve/skip individually.

If the user says **"skip"**, make no changes and summarise what was found without writing.

---

## Step 6 — Post-Sync Summary

After writing, confirm:

```
✓ Updated {N} application(s):
  #042  Stripe → Rejected
  #037  Cohere → Interview  ← consider scheduling prep with /career-ops interview-prep Cohere

{N} applications unchanged.
{N} applications flagged for manual review (see above).

→ Run /career-ops followup to draft follow-ups for active applications.
→ Run /career-ops interview-prep {company} to prepare for upcoming interviews.
```

Surface the `/career-ops interview-prep` suggestion for every newly `Interview` status.

---

## Efficiency Notes

- **Batch the searches**: run all `search_threads` calls before fetching any full threads.
  Only call `get_thread` for threads that look relevant (subject/snippet contains
  job-related keywords — skip newsletters, LinkedIn digests, etc.).
- **Limit scope**: only search `after:{application_date}`. Do not read email history
  older than the application date.
- **Respect rate limits**: if > 10 companies to check, process in groups of 10 with a
  brief pause between groups to avoid Gmail API throttling.
- **One thread per company is usually enough**: the most recent thread contains the
  latest signal. Read additional threads only if the first is ambiguous.

---

## Classification Priority

When a thread has mixed signals (e.g., an older "thank you for applying" and a newer
rejection), **the most recent message wins**. Read messages in reverse chronological
order and stop at the first classifiable signal.

Priority order if two signals appear in the same email:
1. Offer (strongest positive)
2. Interview (positive)
3. Rejection (definitive negative)
4. Ignore (weakest — acknowledgement only)
