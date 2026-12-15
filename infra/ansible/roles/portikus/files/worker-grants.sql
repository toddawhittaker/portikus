-- The worker's database privileges, and nothing more (SPEC.md section 24.9,
-- docs/adr/0044-backups-on-the-server.md).  Run as postgres after the
-- migrations by setup, the package's postinst and restore, with psql and
-- ON_ERROR_STOP but without --single-transaction: the file has its own.
-- It revokes everything first, so the grants below are the whole list.
-- A worker query on a new table or with a new verb needs a line here;
-- apps/worker/src/grants.test.ts fails until it has one.
-- Never grant anything on sessions, preview_grants, preview_sessions, the
-- lti_ and account_link tables, or write on users: with those a worker
-- could sign itself in as an administrator.

-- Releases up to 0.1.676 made the worker a member of portikus.  This runs
-- on its own, before the transaction, so it holds even if a grant fails.
DO $$ BEGIN
	IF EXISTS (
		SELECT FROM pg_auth_members m
		JOIN pg_roles g ON g.oid = m.roleid
		JOIN pg_roles w ON w.oid = m.member
		WHERE g.rolname = 'portikus' AND w.rolname = 'portikus-worker'
	) THEN
		REVOKE portikus FROM "portikus-worker";
	END IF;
END $$;

BEGIN;

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM "portikus-worker";
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM "portikus-worker";

GRANT SELECT ON users TO "portikus-worker";
-- The daily expiry reminder reads these columns of a key and records which
-- expiry it told about (SPEC.md section 24.13); never the stored hash, the
-- scope or when the key was last used.
GRANT SELECT (id, user_id, name, display_prefix, expires_at, period_days, revoked_at, expiry_reminded_for) ON api_keys TO "portikus-worker";
GRANT UPDATE (expiry_reminded_for) ON api_keys TO "portikus-worker";
GRANT SELECT ON egress_entries, egress_blocked_entries TO "portikus-worker";
GRANT INSERT ON audit_events TO "portikus-worker";
-- Enough to count failed sign-ins for an alert; never who, what or details.
GRANT SELECT (action, result, at) ON audit_events TO "portikus-worker";

-- Seeds the first row; after that it changes only the egress apply outcome,
-- the controller check time and the alert flags (SPEC.md sections 24.4, 24.13).
GRANT SELECT ON settings TO "portikus-worker";
-- The two alert explanation switches, so the forwarder knows whether to wait
-- for the stored text (SPEC.md section 20.4); never the key or the model.
GRANT SELECT (triage_enabled, triage_forward) ON ai_settings TO "portikus-worker";
GRANT INSERT (id, shutdown_grace_seconds) ON settings TO "portikus-worker";
GRANT UPDATE (egress_applied_version, egress_applied_at, egress_apply_error,
	controller_checked_at, alert_reboot_raised, alert_signin_raised,
	alert_root_fs_raised, alert_incus_raised)
	ON settings TO "portikus-worker";
-- The profile eth0 caps the limits sync last saw (SPEC.md section 23.6), so a
-- worker restart is not taken for a profile change; no other site limit.
GRANT UPDATE (profile_network_caps) ON settings TO "portikus-worker";

GRANT SELECT, UPDATE ON workspaces, terminals, projects, backup_status
	TO "portikus-worker";
GRANT DELETE ON terminals TO "portikus-worker";
GRANT SELECT, UPDATE, DELETE ON workspace_process_snapshots, workspace_process_stops
	TO "portikus-worker";
GRANT SELECT, INSERT, UPDATE ON backup_requests, package_survey_counts
	TO "portikus-worker";
GRANT SELECT, INSERT, DELETE ON notifications, recovery_points,
	workspace_usage_samples TO "portikus-worker";
-- Each kept alert's mark of having been sent off the site (SPEC.md section 20.3).
GRANT UPDATE (forwarded_to_operator_at) ON notifications TO "portikus-worker";
GRANT SELECT, INSERT, UPDATE, DELETE ON workspace_connections, health_samples,
	egress_blocked_names, package_survey_days TO "portikus-worker";

-- Shared Docker pull storage (ADR 0045): seed jobs, the seed and usage.
GRANT SELECT, UPDATE, DELETE ON docker_seed_jobs TO "portikus-worker";
GRANT SELECT, INSERT, DELETE ON docker_image_presence TO "portikus-worker";
GRANT SELECT, INSERT, UPDATE, DELETE ON docker_seed TO "portikus-worker";
GRANT SELECT, INSERT, UPDATE, DELETE ON docker_image_pulls TO "portikus-worker";

-- Coding-agent usage counts (ADR 0057): upserted every 5 minutes, pruned daily.
GRANT SELECT, INSERT, UPDATE, DELETE ON agent_usage_days TO "portikus-worker";

-- Student data retention (SPEC.md section 25.10): the worker selects, warns
-- and deletes only through these functions of migration 0081, which run as
-- portikus and check the rule themselves, so the worker needs no read of
-- the course tables and no write on users.
GRANT EXECUTE ON FUNCTION public.retention_students(),
	public.retention_clear_warnings(), public.retention_record_warning(uuid),
	public.retention_claim_student(uuid), public.retention_delete_student(uuid)
	TO "portikus-worker";

-- The network guard asks when a direction was last lifted through this
-- function of migration 0095, which runs as portikus and returns only a time,
-- so the worker needs no read of an audit row's target or metadata
-- (SPEC.md sections 24.9 and 23.6).
GRANT EXECUTE ON FUNCTION public.last_network_lift_at(uuid, text)
	TO "portikus-worker";

GRANT USAGE ON SEQUENCE audit_events_id_seq, health_samples_id_seq,
	workspace_usage_samples_id_seq TO "portikus-worker";

-- The worker may only append to audit_events, so the daily retention sweep
-- (SPEC.md section 25.10) goes through this function.  It runs as portikus,
-- which owns audit_events, not as the postgres superuser that applies this
-- file.  The 365-day cutoff is fixed here: the caller picks only the batch size, so it
-- cannot reach a recent row.  One call is one short statement.  While the
-- retention hold is on it deletes nothing, so a worker that skips its own
-- check still cannot erase what the hold keeps (SPEC.md section 24.11).
-- It reads the hold FOR SHARE and keeps that lock through its delete, so a
-- hold the administrator is setting (FOR UPDATE on the same row) is either
-- committed before the batch reads it or waits until the batch is done.
-- That lock also makes every other write to settings row 1 (the worker's
-- alert flags, an administrator's settings save) wait for the batch, which
-- is why the batch size is capped and each call stays short.
CREATE OR REPLACE FUNCTION public.prune_audit_events(batch_size integer)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
	removed integer;
BEGIN
	IF coalesce((SELECT audit_retention_hold FROM public.settings WHERE id = 1 FOR SHARE), false) THEN
		RETURN 0;
	END IF;
	WITH old AS (
		SELECT id FROM public.audit_events
		WHERE at < pg_catalog.now() - interval '365 days'
		ORDER BY id
		LIMIT greatest(1, least(coalesce(batch_size, 5000), 10000))
	)
	DELETE FROM public.audit_events a USING old WHERE a.id = old.id;
	GET DIAGNOSTICS removed = ROW_COUNT;
	RETURN removed;
END;
$$;
ALTER FUNCTION public.prune_audit_events(integer) OWNER TO portikus;
REVOKE ALL ON FUNCTION public.prune_audit_events(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.prune_audit_events(integer) TO "portikus-worker";

COMMIT;
