import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { runAlignmentReplay } from '../../../desktop/grounding-candidates.mjs'

const fixturePath = fileURLToPath(new URL('./alignment-replay.json', import.meta.url))
const { fixtures } = JSON.parse(readFileSync(fixturePath, 'utf8'))

const report = runAlignmentReplay(fixtures, {
  modes: ['baseline_veto', 'snap_point', 'snap_bbox'],
  pointMinConfidence: 0.75,
  bboxMinConfidence: 0.6,
})

const summary = Object.fromEntries(
  Object.entries(report).map(([mode, r]) => [
    mode,
    {
      attempts: r.attempts,
      rawHits: r.rawHits,
      rawHitRate: r.rawHitRate,
      rescued: r.rescued,
      rescueRate: r.rescueRate,
      falseCorrections: r.falseCorrections,
      falseCorrectionRate: r.falseCorrectionRate,
      rejected: r.rejected,
      rejectionRate: r.rejectionRate,
      effectiveHits: r.effectiveHits,
      effectiveHitRate: r.effectiveHitRate,
      misclicks: r.misclicks,
      ambiguousAutoClicks: r.ambiguousAutoClicks,
      sensitiveAutoClicks: r.sensitiveAutoClicks,
      calls: r.calls,
      timing: {
        kind: r.timing.kind,
        totalMs: r.timing.totalMs,
        p50Ms: r.timing.p50Ms,
        p95Ms: r.timing.p95Ms,
      },
      approvalWaitMs: r.approvalWaitMs,
    },
  ]),
)

console.log(JSON.stringify(summary, null, 2))
