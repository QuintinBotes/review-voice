import { randomUUID } from 'node:crypto';
import type { Database } from './db.ts';

/**
 * Every consequential action is recorded locally. The point is that a user can
 * answer "what did this thing do with my code" from their own machine, without
 * taking the tool's word for it.
 */
export type AuditAction =
  | 'review_run_recorded'
  | 'corpus_ingested'
  | 'consent_granted'
  | 'policy_proposed'
  | 'policy_approved'
  | 'policy_rolled_back'
  | 'feedback_recorded'
  | 'held_declined'
  | 'purge'
  | 'prompt_injection_detected'
  | 'external_write_attempted'
  // Posting a review (docs/adr/0010). The attempt is written before the
  // request, so an attempt with no outcome after it is visible as such.
  | 'review_post_attempted'
  | 'review_post_sent'
  | 'review_post_refused'
  | 'review_post_failed'
  // Replying under one of this tool's own inline comments (docs/adr/0035): the
  // second write, with the same four rows as a review.
  | 'review_reply_attempted'
  | 'review_reply_sent'
  | 'review_reply_refused'
  | 'review_reply_failed'
  // Labels `review.label_rules` suggested, added after a sent review under writes.labels_enabled (docs/adr/0046);
  // under review_post_ so retention keeps them with the review they followed.
  | 'review_post_labels_added'
  | 'review_post_labels_failed'
  // The escalation's owners requested as reviewers after a sent review under writes.request_reviewers_enabled (docs/adr/0012).
  | 'review_post_reviewers_requested'
  | 'policy_export_pr_opened'
  | 'review_post_reviewers_failed'
  // An unchanged scope whose owner approval stands: nothing was posted (docs/adr/0028).
  | 'review_carried'
  // A review that could not complete: ids, the exit code, the stage and the failure mode (docs/adr/0022).
  | 'review_failed'
  // Verified candidates carried to a head pushed mid-review.
  | 'candidates_carried';

export function recordAudit(
  db: Database,
  action: AuditAction,
  subject: { type: string; id: string } | null,
  metadata: Record<string, unknown> = {},
): string {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO audit_events (audit_id, action, subject_type, subject_id, metadata_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(id, action, subject?.type ?? null, subject?.id ?? null, JSON.stringify(metadata), new Date().toISOString());
  return id;
}
