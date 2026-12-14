import { type Kysely, sql } from "kysely";

/**
 * Network usage, the network guard, separate upload and download caps, and
 * the site's workspace limits as settings (SPEC.md sections 19.4 and 20.1,
 * ADR 0089).
 *
 * - A single `networkMbit` cap in `limits_config` and `limits_applied`
 *   becomes the same value each way, so no capped workspace changes.
 * - Guard samples gain eth0's byte counters; older samples keep null.
 * - `workspaces.network_throttle` holds the network guard's throttle.
 * - `settings` gains the network guard values and the site's workspace
 *   limits. The limit defaults are the values the Incus profile had.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
	for (const column of ["limits_config", "limits_applied"]) {
		const c = sql.ref(column);
		await sql`update workspaces
			set ${c} = (${c} - 'networkMbit') || jsonb_build_object(
				'networkUpMbit', ${c}->'networkMbit',
				'networkDownMbit', ${c}->'networkMbit')
			where ${c} ? 'networkMbit'`.execute(db);
	}

	await sql`alter table workspace_usage_samples
		add column rx_bytes bigint,
		add column tx_bytes bigint`.execute(db);

	await sql`alter table workspaces add column network_throttle jsonb`.execute(db);

	await sql`alter table settings
		add column network_guard_enabled boolean not null default true,
		add column network_guard_window_minutes int not null default 15
			constraint settings_network_guard_window_minutes_check
			check (network_guard_window_minutes between 5 and 60),
		add column network_guard_up_threshold_mbit int not null default 5
			constraint settings_network_guard_up_threshold_mbit_check
			check (network_guard_up_threshold_mbit between 1 and 10000),
		add column network_guard_down_threshold_mbit int not null default 100
			constraint settings_network_guard_down_threshold_mbit_check
			check (network_guard_down_threshold_mbit between 1 and 10000),
		add column network_throttle_up_mbit int not null default 2
			constraint settings_network_throttle_up_mbit_check
			check (network_throttle_up_mbit between 1 and 10000),
		add column network_throttle_down_mbit int not null default 10
			constraint settings_network_throttle_down_mbit_check
			check (network_throttle_down_mbit between 1 and 10000),
		add column network_guard_lift_minutes int not null default 15
			constraint settings_network_guard_lift_minutes_check
			check (network_guard_lift_minutes between 5 and 120),
		add constraint settings_network_throttle_up_below_threshold
			check (network_throttle_up_mbit < network_guard_up_threshold_mbit),
		add constraint settings_network_throttle_down_below_threshold
			check (network_throttle_down_mbit < network_guard_down_threshold_mbit),
		add column workspace_cpu int not null default 2
			constraint settings_workspace_cpu_check
			check (workspace_cpu between 1 and 64),
		add column workspace_memory_mib int not null default 4096
			constraint settings_workspace_memory_mib_check
			check (workspace_memory_mib between 512 and 262144),
		add column workspace_processes int not null default 2000
			constraint settings_workspace_processes_check
			check (workspace_processes between 500 and 32768),
		add column workspace_network_up_mbit int not null default 10
			constraint settings_workspace_network_up_mbit_check
			check (workspace_network_up_mbit between 1 and 10000),
		add column workspace_network_down_mbit int not null default 200
			constraint settings_workspace_network_down_mbit_check
			check (workspace_network_down_mbit between 1 and 10000),
		add column workspace_home_gib int not null default 25
			constraint settings_workspace_home_gib_check
			check (workspace_home_gib between 1 and 1024),
		add column workspace_docker_gib int not null default 20
			constraint settings_workspace_docker_gib_check
			check (workspace_docker_gib between 1 and 1024)`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`alter table settings
		drop constraint settings_network_throttle_up_below_threshold,
		drop constraint settings_network_throttle_down_below_threshold,
		drop column network_guard_enabled,
		drop column network_guard_window_minutes,
		drop column network_guard_up_threshold_mbit,
		drop column network_guard_down_threshold_mbit,
		drop column network_throttle_up_mbit,
		drop column network_throttle_down_mbit,
		drop column network_guard_lift_minutes,
		drop column workspace_cpu,
		drop column workspace_memory_mib,
		drop column workspace_processes,
		drop column workspace_network_up_mbit,
		drop column workspace_network_down_mbit,
		drop column workspace_home_gib,
		drop column workspace_docker_gib`.execute(db);
	await sql`alter table workspaces drop column network_throttle`.execute(db);
	await sql`alter table workspace_usage_samples
		drop column rx_bytes,
		drop column tx_bytes`.execute(db);
	// One cap for both directions again: the download one, the larger by default.
	for (const column of ["limits_config", "limits_applied"]) {
		const c = sql.ref(column);
		await sql`update workspaces
			set ${c} = (${c} - 'networkUpMbit' - 'networkDownMbit')
				|| jsonb_strip_nulls(jsonb_build_object('networkMbit',
					coalesce(${c}->'networkDownMbit', ${c}->'networkUpMbit')))
			where ${c} ?| array['networkUpMbit', 'networkDownMbit']`.execute(db);
	}
}
