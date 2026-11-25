export const meta = {
  name: 'kai-research-fanout',
  description: 'One research wave: fan out tiered worker/analyst subagents; findings to disk, tiny schema-capped summaries back',
  phases: [{ title: 'Research' }],
}

const A = typeof args === 'string' ? JSON.parse(args) : (args ?? {})

const MAX_Q_PER_WAVE = 12
const MAX_WIDE_PER_WAVE = 6
const ALLOWED_MODELS = ['haiku', 'sonnet', 'opus']
const ALLOWED_TIERS = ['worker', 'analyst']
const ALLOWED_REACH = ['normal', 'wide']
// The wide budget is stated here and in the analyst charter; the charter's maxTurns backs it.
const WIDE_LINE = 'Reach: wide — your budget for this task is 10 WebSearch calls and 16 WebFetch calls'

if (!Array.isArray(A.questions) || A.questions.length === 0) throw new Error('args.questions is empty')
if (!A.outdir) throw new Error('args.outdir missing (absolute findings dir)')
if (!A.today) throw new Error('args.today missing (YYYY-MM-DD; scripts cannot read the clock)')
const maxAgents = A.max_agents ?? 16
const wave = A.wave ?? 1

if (A.questions.length > MAX_Q_PER_WAVE) throw new Error(`wave cap ${MAX_Q_PER_WAVE} exceeded: ${A.questions.length} questions`)
// The script sees one wave at a time, so the run budget holds across waves only if the
// caller says what the run has already spent. Until 0.5.0 it compared the budget with
// the current wave alone, and a run of several waves could pass it wave by wave.
if (wave > 1 && !Number.isInteger(A.agents_spent)) {
  throw new Error(`wave ${wave} needs args.agents_spent: the number of agents this run has already used in earlier waves`)
}
const spent = A.agents_spent ?? 0
if (!Number.isInteger(spent) || spent < 0) throw new Error(`bad agents_spent "${A.agents_spent}" (a non-negative integer)`)
if (spent + A.questions.length > maxAgents) {
  throw new Error(`run agent budget ${maxAgents} exceeded: ${spent} spent + ${A.questions.length} in this wave`)
}
for (const q of A.questions) {
  if (!q.slug || !q.question) throw new Error(`question missing slug or text: ${JSON.stringify(q).slice(0, 120)}`)
  if (!ALLOWED_TIERS.includes(q.tier)) throw new Error(`bad tier "${q.tier}" on ${q.slug}`)
  if (!ALLOWED_MODELS.includes(q.model)) throw new Error(`bad model "${q.model}" on ${q.slug} (haiku|sonnet|opus only)`)
  // A question that serves no named criterion is how a run ends up ranked on its
  // brightest column instead of its decision. Planning-side only: not sent to the agent.
  if (typeof q.serves !== 'string' || !q.serves.trim()) {
    throw new Error(`question "${q.slug}" has no serves: name the decision criterion it feeds, or the literal "orientation"`)
  }
  // Reach widens only with the tier: a retrieval worker handed sixteen pages distils
  // them worse, so the wide budget exists for the judgment tier alone.
  if (q.reach !== undefined && !ALLOWED_REACH.includes(q.reach)) throw new Error(`bad reach "${q.reach}" on ${q.slug} (normal|wide)`)
  if (q.reach === 'wide' && q.tier !== 'analyst') throw new Error(`reach "wide" on ${q.slug} needs tier "analyst"`)
}
const opusCount = A.questions.filter((q) => q.model === 'opus').length
if (opusCount > 2) throw new Error(`opus-tier questions capped at 2 per wave, got ${opusCount}`)
const wideCount = A.questions.filter((q) => q.reach === 'wide').length
if (wideCount > MAX_WIDE_PER_WAVE) throw new Error(`wide-reach questions capped at ${MAX_WIDE_PER_WAVE} per wave, got ${wideCount}`)

const RET = {
  type: 'object',
  additionalProperties: false,
  required: ['file', 'write', 'status', 'tldr', 'n_claims', 'contradictions', 'absence', 'notable'],
  properties: {
    file: { type: 'string' },
    // Required since 0.6.0. A security hook may refuse a Write by its content and name
    // no cause; the charters then defang the URLs, then cut the file, and this field says
    // which happened, so the lead can count lost files instead of finding them missing.
    write: {
      enum: ['ok', 'defanged', 'reduced', 'failed'],
      description: 'ok = the Write tool reported success for this path; defanged = written with hxxp(s):// links after a refusal; reduced = written without Findings after a second refusal; failed = nothing written',
    },
    status: { enum: ['ok', 'partial', 'failed'] },
    tldr: { type: 'string', maxLength: 1000 },
    n_claims: { type: 'integer' },
    contradictions: { type: 'array', items: { type: 'string', maxLength: 200 }, maxItems: 5 },
    // Required, not optional: an agent that may omit "what I could not find" omits it,
    // and the claim resurfaces as a fact in the report. Empty array is the clean answer.
    absence: { type: 'array', items: { type: 'string', maxLength: 200 }, maxItems: 5 },
    notable: { type: 'array', items: { type: 'string', maxLength: 150 }, maxItems: 3 },
  },
}

const pad = (n) => String(n).padStart(2, '0')

log(`wave ${wave}: ${A.questions.length} agents (${opusCount} opus, ${wideCount} wide), run total ${spent + A.questions.length} of ${maxAgents} -> ${A.outdir}`)

const results = await pipeline(A.questions, (q, _orig, i) => {
  const file = `${A.outdir}/${wave}${pad(i + 1)}-${q.slug}.md`
  const prompt = [
    `Research question: ${q.question}`,
    q.done_means ? `Done means: ${q.done_means}` : '',
    `Write your findings file to exactly this path: ${file}`,
    // Agent definitions load at session start, so a charter edited mid-session is not the
    // one a collector gets; this line rides with every call. (Probe 2026-11-25: a collector
    // on the pre-0.6.0 charter had its Write refused and still replied write "ok".)
    'If that Write is refused, follow the refused-write steps of your charter (rewrite with hxxps:// links, then without Findings); reply write "ok" only if the Write tool reported success for this path.',
    `Access date for source stamps: ${A.today}`,
    q.tier === 'analyst' ? `Sibling findings directory (Read/Grep allowed): ${A.outdir}` : '',
    q.reach === 'wide' ? WIDE_LINE : '',
  ].filter(Boolean).join('\n')
  return agent(prompt, {
    agentType: q.tier === 'analyst' ? 'kai-research:kai-research-analyst' : 'kai-research:kai-research-worker',
    model: q.model,
    effort: q.tier === 'analyst' ? 'medium' : 'low',
    schema: RET,
    phase: 'Research',
    label: `${q.tier}:${q.slug}`,
  })
})

const ok = results.filter(Boolean)
const nAbsence = ok.reduce((s, r) => s + (r.absence?.length ?? 0), 0)
// Printed on every wave, clean ones included: a tally that appears only when something
// went wrong cannot be told apart from one that was never taken.
const writes = { ok: 0, defanged: 0, reduced: 0, failed: 0 }
for (const r of ok) writes[r.write] = (writes[r.write] ?? 0) + 1
const fallbacks = ok.filter((r) => r.write !== 'ok').map((r) => ({ file: r.file, write: r.write }))
log(`wave ${wave} done: ${ok.length}/${A.questions.length} returned, ${nAbsence} absence claim(s) — none of them a fact until verified`)
log(`wave ${wave} files: ${writes.ok} ok / ${writes.defanged} defanged / ${writes.reduced} reduced / ${writes.failed} not written; ${A.questions.length - ok.length} agent(s) returned nothing — check every path on disk before reading (SKILL.md §4)`)
return { wave, results: ok, agents_spent: spent + A.questions.length, writes, fallbacks }
