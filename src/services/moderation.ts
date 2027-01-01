import { pool } from '../db';
import { HttpError } from '../errors';
import { type Me, uuid } from '../guard';
import { isModerator } from './account';

const SEVERITY: Record<string, string> = {
  underage: 'high',
  threat: 'high',
  sexual: 'high',
  harassment: 'medium',
  hate: 'medium',
  spam: 'low',
  other: 'low',
};

export async function report(me: Me, reportedId: string, context: string, body: { category?: unknown; note?: unknown }, evidence: string) {
  const category = String(body.category ?? '');
  if (!SEVERITY[category]) throw new HttpError(400, 'Choose what is wrong');
  await pool.query(
    `INSERT INTO reports (reporter_id, reported_id, context, category, note, evidence, severity)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [me.id, reportedId, context, category, String(body.note ?? '').slice(0, 500), evidence.slice(0, 4000), SEVERITY[category]],
  );
}

function requireModerator(me: Me) {
  if (!isModerator(me)) throw new HttpError(403, 'Moderators only');
}

/** The queue shows reports and their evidence only. There is no route for browsing conversations. */
export async function queue(me: Me) {
  requireModerator(me);
  const [reports, audit, requests] = await Promise.all([
    pool.query(
      `SELECT r.id, r.context, r.category, r.severity, r.status, r.note, r.evidence, r.created_at AS "createdAt",
              COALESCE(u.display_name, 'Deleted account') AS "reportedName"
       FROM reports r LEFT JOIN users u ON u.id = r.reported_id
       ORDER BY (r.status <> 'open'), array_position(ARRAY['high','medium','low'], r.severity), r.created_at LIMIT 200`,
    ),
    pool.query(
      `SELECT a.id, a.report_id AS "reportId", a.action, a.note, a.created_at AS "createdAt", u.display_name AS "moderator"
       FROM audit_log a LEFT JOIN users u ON u.id = a.moderator_id ORDER BY a.id DESC LIMIT 100`,
    ),
    pool.query(
      `SELECT id, type, detail, status, created_at AS "createdAt" FROM account_requests
       WHERE status <> 'closed' ORDER BY created_at LIMIT 100`,
    ),
  ]);
  return { reports: reports.rows, audit: audit.rows, requests: requests.rows };
}

export async function act(me: Me, reportId: string, action: unknown, note: unknown) {
  requireModerator(me);
  const status = { dismiss: 'dismissed', warn: 'warned', suspend: 'suspended', ban: 'banned' }[String(action)];
  if (!status) throw new HttpError(400, 'Unknown action');
  const { rows } = await pool.query(
    `UPDATE reports SET status = $2 WHERE id = $1 AND status = 'open' RETURNING reported_id`,
    [uuid(reportId, 'Report not found'), status],
  );
  if (!rows[0]) throw new HttpError(409, 'This case is already closed');
  if (action === 'suspend' || action === 'ban') {
    await pool.query(
      `UPDATE users SET suspended_until = CASE WHEN $2 THEN 'infinity'::timestamptz ELSE now() + interval '7 days' END WHERE id = $1`,
      [rows[0].reported_id, action === 'ban'],
    );
  }
  await pool.query('INSERT INTO audit_log (moderator_id, report_id, action, note) VALUES ($1, $2, $3, $4)', [
    me.id,
    reportId,
    action,
    String(note ?? '').slice(0, 500),
  ]);
}
