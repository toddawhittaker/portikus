import type { Migration } from "kysely/migration";
import { down as down0001, up as up0001 } from "./0001_workspaces.js";
import { down as down0002, up as up0002 } from "./0002_users_sessions.js";
import { down as down0003, up as up0003 } from "./0003_terminals.js";
import { down as down0004, up as up0004 } from "./0004_projects.js";
import { down as down0005, up as up0005 } from "./0005_settings.js";
import { down as down0006, up as up0006 } from "./0006_log_level.js";
import { down as down0007, up as up0007 } from "./0007_editor_settings.js";
import { down as down0008, up as up0008 } from "./0008_preview.js";
import { down as down0009, up as up0009 } from "./0009_project_directory_id.js";
import { down as down0010, up as up0010 } from "./0010_terminal_theme.js";
import { down as down0011, up as up0011 } from "./0011_terminal_agent.js";
import { down as down0012, up as up0012 } from "./0012_profile.js";
import { down as down0013, up as up0013 } from "./0013_recovery.js";
import { down as down0014, up as up0014 } from "./0014_admin.js";
import { down as down0015, up as up0015 } from "./0015_lti.js";
import { down as down0016, up as up0016 } from "./0016_account_links.js";
import { down as down0017, up as up0017 } from "./0017_session_method.js";
import { down as down0018, up as up0018 } from "./0018_setup_codes.js";
import { down as down0019, up as up0019 } from "./0019_local_admin.js";
import { down as down0020, up as up0020 } from "./0020_resource_guard.js";
import { down as down0021, up as up0021 } from "./0021_notifications.js";
import { down as down0022, up as up0022 } from "./0022_api_request_samples.js";
import { down as down0023, up as up0023 } from "./0023_guard_idle_lift.js";
import { down as down0024, up as up0024 } from "./0024_process_snapshots.js";
import { down as down0025, up as up0025 } from "./0025_egress.js";
import { down as down0026, up as up0026 } from "./0026_backups.js";
import { down as down0027, up as up0027 } from "./0027_workspace_limits.js";
import { down as down0028, up as up0028 } from "./0028_throttle_hold.js";
import { down as down0029, up as up0029 } from "./0029_package_survey.js";
import { down as down0030, up as up0030 } from "./0030_egress_blocked_sites.js";
import { down as down0031, up as up0031 } from "./0031_docker_cache.js";
import { down as down0032, up as up0032 } from "./0032_docker_pull_days.js";
import { down as down0033, up as up0033 } from "./0033_ghcr_default_on.js";
import { down as down0034, up as up0034 } from "./0034_keep_running.js";
import { down as down0035, up as up0035 } from "./0035_docker_seed_images_set.js";
import {
	down as down0036,
	up as up0036,
} from "./0036_start_retries_and_controller_check.js";
import { down as down0037, up as up0037 } from "./0037_second_factor.js";
import { down as down0038, up as up0038 } from "./0038_account_invitations.js";
import { down as down0039, up as up0039 } from "./0039_notification_flags.js";
import { down as down0040, up as up0040 } from "./0040_signin_counters.js";
import { down as down0041, up as up0041 } from "./0041_lti_roster_and_deep_linking.js";
import { down as down0042, up as up0042 } from "./0042_project_shares.js";
import { down as down0043, up as up0043 } from "./0043_agent_usage_days.js";
import { down as down0044, up as up0044 } from "./0044_dex_account_issuer.js";
import { down as down0046, up as up0046 } from "./0046_docker_seed_image_bytes.js";
import { down as down0047, up as up0047 } from "./0047_voice_input_switch.js";
import { down as down0048, up as up0048 } from "./0048_live_help.js";
import { down as down0049, up as up0049 } from "./0049_account_email.js";
import { down as down0050, up as up0050 } from "./0050_course_profile.js";
import { down as down0051, up as up0051 } from "./0051_code_help_languages.js";
import { down as down0052, up as up0052 } from "./0052_terminal_kind.js";
import { down as down0053, up as up0053 } from "./0053_chat_settings.js";
import { down as down0054, up as up0054 } from "./0054_alert_state.js";
import { down as down0055, up as up0055 } from "./0055_check_runs.js";
import { down as down0057, up as up0057 } from "./0057_coding_agents_auto_update.js";
import { down as down0058, up as up0058 } from "./0058_api_keys.js";
import { down as down0059, up as up0059 } from "./0059_audit_arrival.js";
import { down as down0060, up as up0060 } from "./0060_audit_via_assistant.js";
import { down as down0061, up as up0061 } from "./0061_ai_settings.js";
import { down as down0062, up as up0062 } from "./0062_assistant_conversations.js";
import { down as down0063, up as up0063 } from "./0063_ai_usage_days.js";
import { down as down0064, up as up0064 } from "./0064_model_prices.js";
import { down as down0065, up as up0065 } from "./0065_model_output_price.js";
import { down as down0066, up as up0066 } from "./0066_alert_triage.js";
import { down as down0067, up as up0067 } from "./0067_weekly_digest.js";
import { down as down0068, up as up0068 } from "./0068_session_lifecycle.js";
import { down as down0069, up as up0069 } from "./0069_destructive_key_expiry.js";
import { down as down0070, up as up0070 } from "./0070_upstream_issuer.js";
import { down as down0071, up as up0071 } from "./0071_audit_request_id.js";
import { down as down0072, up as up0072 } from "./0072_account_email_sent_at.js";
import { down as down0073, up as up0073 } from "./0073_lti_login_target.js";
import { down as down0074, up as up0074 } from "./0074_share_course.js";
import { down as down0075, up as up0075 } from "./0075_course_close.js";
import { down as down0076, up as up0076 } from "./0076_share_course_required.js";
import { down as down0077, up as up0077 } from "./0077_roster_daily_at.js";
import { down as down0078, up as up0078 } from "./0078_assistant_approval_session.js";
import { down as down0079, up as up0079 } from "./0079_project_missing_since.js";
import { down as down0080, up as up0080 } from "./0080_restore_notice.js";
import { down as down0081, up as up0081 } from "./0081_student_retention.js";
import { down as down0082, up as up0082 } from "./0082_alert_incus.js";
import { down as down0083, up as up0083 } from "./0083_agent_provider_keys.js";
import { down as down0084, up as up0084 } from "./0084_incident_settings.js";
import { down as down0085, up as up0085 } from "./0085_workspace_process_stops.js";
import { down as down0086, up as up0086 } from "./0086_retention_claim_courses.js";
import { down as down0087, up as up0087 } from "./0087_retention_claim_key_share.js";
import { down as down0090, up as up0090 } from "./0090_alert_kept_forwarded.js";
import { down as down0091, up as up0091 } from "./0091_kept_alert_forwarded_mark.js";
import { down as down0092, up as up0092 } from "./0092_reapply_workspace_limits.js";
import { down as down0093, up as up0093 } from "./0093_workspace_errored_at.js";
import { down as down0094, up as up0094 } from "./0094_network_usage.js";
import { down as down0095, up as up0095 } from "./0095_last_network_lift_at.js";
import { down as down0096, up as up0096 } from "./0096_profile_network_caps.js";

/**
 * Static migration map. Avoids a filesystem provider so the migrator works
 * from bundled output without reading the disk at runtime.
 */
export const migrations: Record<string, Migration> = {
	"0001_workspaces": { up: up0001, down: down0001 },
	"0002_users_sessions": { up: up0002, down: down0002 },
	"0003_terminals": { up: up0003, down: down0003 },
	"0004_projects": { up: up0004, down: down0004 },
	"0005_settings": { up: up0005, down: down0005 },
	"0006_log_level": { up: up0006, down: down0006 },
	"0007_editor_settings": { up: up0007, down: down0007 },
	"0008_preview": { up: up0008, down: down0008 },
	"0009_project_directory_id": { up: up0009, down: down0009 },
	"0010_terminal_theme": { up: up0010, down: down0010 },
	"0011_terminal_agent": { up: up0011, down: down0011 },
	"0012_profile": { up: up0012, down: down0012 },
	"0013_recovery": { up: up0013, down: down0013 },
	"0014_admin": { up: up0014, down: down0014 },
	"0015_lti": { up: up0015, down: down0015 },
	"0016_account_links": { up: up0016, down: down0016 },
	"0017_session_method": { up: up0017, down: down0017 },
	"0018_setup_codes": { up: up0018, down: down0018 },
	"0019_local_admin": { up: up0019, down: down0019 },
	"0020_resource_guard": { up: up0020, down: down0020 },
	"0021_notifications": { up: up0021, down: down0021 },
	"0022_api_request_samples": { up: up0022, down: down0022 },
	"0023_guard_idle_lift": { up: up0023, down: down0023 },
	"0024_process_snapshots": { up: up0024, down: down0024 },
	"0025_egress": { up: up0025, down: down0025 },
	"0026_backups": { up: up0026, down: down0026 },
	"0027_workspace_limits": { up: up0027, down: down0027 },
	"0028_throttle_hold": { up: up0028, down: down0028 },
	"0029_package_survey": { up: up0029, down: down0029 },
	"0030_egress_blocked_sites": { up: up0030, down: down0030 },
	"0031_docker_cache": { up: up0031, down: down0031 },
	"0032_docker_pull_days": { up: up0032, down: down0032 },
	"0033_ghcr_default_on": { up: up0033, down: down0033 },
	"0034_keep_running": { up: up0034, down: down0034 },
	"0035_docker_seed_images_set": { up: up0035, down: down0035 },
	"0036_start_retries_and_controller_check": { up: up0036, down: down0036 },
	"0037_second_factor": { up: up0037, down: down0037 },
	"0038_account_invitations": { up: up0038, down: down0038 },
	"0039_notification_flags": { up: up0039, down: down0039 },
	"0040_signin_counters": { up: up0040, down: down0040 },
	"0041_lti_roster_and_deep_linking": { up: up0041, down: down0041 },
	"0042_project_shares": { up: up0042, down: down0042 },
	"0043_agent_usage_days": { up: up0043, down: down0043 },
	"0044_dex_account_issuer": { up: up0044, down: down0044 },
	"0046_docker_seed_image_bytes": { up: up0046, down: down0046 },
	"0047_voice_input_switch": { up: up0047, down: down0047 },
	"0048_live_help": { up: up0048, down: down0048 },
	"0049_account_email": { up: up0049, down: down0049 },
	"0050_course_profile": { up: up0050, down: down0050 },
	"0051_code_help_languages": { up: up0051, down: down0051 },
	"0052_terminal_kind": { up: up0052, down: down0052 },
	"0053_chat_settings": { up: up0053, down: down0053 },
	"0054_alert_state": { up: up0054, down: down0054 },
	"0055_check_runs": { up: up0055, down: down0055 },
	"0057_coding_agents_auto_update": { up: up0057, down: down0057 },
	"0058_api_keys": { up: up0058, down: down0058 },
	"0059_audit_arrival": { up: up0059, down: down0059 },
	"0060_audit_via_assistant": { up: up0060, down: down0060 },
	"0061_ai_settings": { up: up0061, down: down0061 },
	"0062_assistant_conversations": { up: up0062, down: down0062 },
	"0063_ai_usage_days": { up: up0063, down: down0063 },
	"0064_model_prices": { up: up0064, down: down0064 },
	"0065_model_output_price": { up: up0065, down: down0065 },
	"0066_alert_triage": { up: up0066, down: down0066 },
	"0067_weekly_digest": { up: up0067, down: down0067 },
	"0068_session_lifecycle": { up: up0068, down: down0068 },
	"0069_destructive_key_expiry": { up: up0069, down: down0069 },
	"0070_upstream_issuer": { up: up0070, down: down0070 },
	"0071_audit_request_id": { up: up0071, down: down0071 },
	"0072_account_email_sent_at": { up: up0072, down: down0072 },
	"0073_lti_login_target": { up: up0073, down: down0073 },
	"0074_share_course": { up: up0074, down: down0074 },
	"0075_course_close": { up: up0075, down: down0075 },
	"0076_share_course_required": { up: up0076, down: down0076 },
	"0077_roster_daily_at": { up: up0077, down: down0077 },
	"0078_assistant_approval_session": { up: up0078, down: down0078 },
	"0079_project_missing_since": { up: up0079, down: down0079 },
	"0080_restore_notice": { up: up0080, down: down0080 },
	"0081_student_retention": { up: up0081, down: down0081 },
	"0082_alert_incus": { up: up0082, down: down0082 },
	"0083_agent_provider_keys": { up: up0083, down: down0083 },
	"0084_incident_settings": { up: up0084, down: down0084 },
	"0085_workspace_process_stops": { up: up0085, down: down0085 },
	"0086_retention_claim_courses": { up: up0086, down: down0086 },
	"0087_retention_claim_key_share": { up: up0087, down: down0087 },
	"0090_alert_kept_forwarded": { up: up0090, down: down0090 },
	"0091_kept_alert_forwarded_mark": { up: up0091, down: down0091 },
	"0092_reapply_workspace_limits": { up: up0092, down: down0092 },
	"0093_workspace_errored_at": { up: up0093, down: down0093 },
	"0094_network_usage": { up: up0094, down: down0094 },
	"0095_last_network_lift_at": { up: up0095, down: down0095 },
	"0096_profile_network_caps": { up: up0096, down: down0096 },
};
