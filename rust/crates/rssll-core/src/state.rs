use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeenCounts {
    pub unseen_count: usize,
    pub unread_count: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeenTransition {
    pub state: u8,
    pub unseen_delta: i8,
    pub unread_delta: i8,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyDecision {
    pub use_prefer_proxy: bool,
    pub proxy_loads: u32,
}

pub fn count_seen_states(item_guids: &[String], states: &HashMap<String, u8>) -> SeenCounts {
    let mut counts = SeenCounts::default();
    for guid in item_guids {
        let state = states.get(guid).copied().unwrap_or(0);
        if state < 2 {
            counts.unread_count += 1;
            if state < 1 {
                counts.unseen_count += 1;
            }
        }
    }
    counts
}

/// Returns the exact state/counter delta for the existing seen/read operations.
pub fn seen_state_transition(current: u8, operation: &str) -> SeenTransition {
    match operation {
        "setSeen" if current == 0 => SeenTransition { state: 1, unseen_delta: -1, unread_delta: 0 },
        "setRead" if current < 2 => SeenTransition {
            state: 2,
            unseen_delta: if current < 1 { -1 } else { 0 },
            unread_delta: -1,
        },
        "unsetRead" if current == 2 => SeenTransition { state: 1, unseen_delta: 0, unread_delta: 1 },
        _ => SeenTransition { state: current, unseen_delta: 0, unread_delta: 0 },
    }
}

/// A missing refresh_minutes value represents the special TTL refresh mode.
pub fn calculate_expire_time_ms(
    updated_ms: i64,
    pub_date_ms: Option<i64>,
    feed_ttl_minutes: i64,
    default_ttl_minutes: i64,
    refresh_minutes: Option<f64>,
    now_ms: i64,
) -> i64 {
    if let Some(minutes) = refresh_minutes {
        return updated_ms.saturating_add((60_000.0 * minutes) as i64);
    }
    let ttl = if feed_ttl_minutes > 0 {
        feed_ttl_minutes
    } else if default_ttl_minutes > 0 {
        default_ttl_minutes
    } else {
        5
    };
    let delta = ttl.saturating_mul(60_000);
    if let Some(pub_date) = pub_date_ms {
        let candidate = pub_date.saturating_add(delta);
        if candidate > now_ms {
            return candidate;
        }
    }
    updated_ms.saturating_add(delta)
}

pub fn retry_delay_ms(fail_count: u32, normal_delay_ms: i64) -> i64 {
    let exponent = fail_count.saturating_sub(1).min(30);
    let multiplier = 1_i64.checked_shl(exponent).unwrap_or(i64::MAX);
    let backoff = 60_000_i64.saturating_mul(multiplier);
    backoff.min(60_000_i64.max(normal_delay_ms))
}

pub fn stale_request_threshold_ms(timeout_seconds: i64) -> i64 {
    let base = if timeout_seconds > 0 {
        timeout_seconds.saturating_mul(3_000)
    } else {
        120_000
    };
    90_000_i64.max(base.saturating_add(30_000))
}

pub fn next_request_generation(current: u64) -> u64 {
    current.saturating_add(1)
}

pub fn proxy_request_decision(prefer_proxy: bool, proxy_loads: u32) -> ProxyDecision {
    if !prefer_proxy {
        return ProxyDecision { use_prefer_proxy: false, proxy_loads };
    }
    let next = proxy_loads.saturating_add(1);
    ProxyDecision {
        use_prefer_proxy: next % 10 != 0,
        proxy_loads: next,
    }
}

pub fn proxy_preference_after_result(
    prefer_proxy: bool,
    proxy_loads: u32,
    used_proxy: bool,
) -> ProxyDecision {
    if used_proxy {
        ProxyDecision { use_prefer_proxy: true, proxy_loads }
    } else if prefer_proxy {
        ProxyDecision { use_prefer_proxy: false, proxy_loads: 0 }
    } else {
        ProxyDecision { use_prefer_proxy: false, proxy_loads }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[test]
    fn seen_counts_follow_current_unread_and_unseen_rules() {
        let guids = vec!["new".into(), "seen".into(), "read".into(), "missing".into()];
        let states = HashMap::from([("seen".into(), 1), ("read".into(), 2)]);
        assert_eq!(count_seen_states(&guids, &states), SeenCounts {
            unseen_count: 2, unread_count: 3,
        });
    }

    #[test]
    fn seen_read_transitions_match_javascript_counter_deltas() {
        assert_eq!(seen_state_transition(0, "setSeen"), SeenTransition { state: 1, unseen_delta: -1, unread_delta: 0 });
        assert_eq!(seen_state_transition(0, "setRead"), SeenTransition { state: 2, unseen_delta: -1, unread_delta: -1 });
        assert_eq!(seen_state_transition(1, "setRead"), SeenTransition { state: 2, unseen_delta: 0, unread_delta: -1 });
        assert_eq!(seen_state_transition(2, "unsetRead"), SeenTransition { state: 1, unseen_delta: 0, unread_delta: 1 });
        assert_eq!(seen_state_transition(2, "setSeen"), SeenTransition { state: 2, unseen_delta: 0, unread_delta: 0 });
    }

    #[test]
    fn ttl_and_fixed_refresh_expiration_match_existing_rules() {
        assert_eq!(calculate_expire_time_ms(1_000_000, Some(1_100_000), 0, 10, None, 1_200_000), 1_700_000);
        assert_eq!(calculate_expire_time_ms(1_000_000, Some(1_100_000), 0, 10, None, 2_000_000), 1_600_000);
        assert_eq!(calculate_expire_time_ms(1_000_000, None, 0, 0, Some(15.0), 0), 1_900_000);
    }

    #[test]
    fn retry_backoff_is_capped_by_normal_refresh_interval() {
        assert_eq!(retry_delay_ms(1, 3_600_000), 60_000);
        assert_eq!(retry_delay_ms(3, 3_600_000), 240_000);
        assert_eq!(retry_delay_ms(8, 120_000), 120_000);
    }

    #[test]
    fn stale_request_and_proxy_cycle_rules_are_stable() {
        assert_eq!(stale_request_threshold_ms(0), 150_000);
        assert_eq!(stale_request_threshold_ms(60), 210_000);
        let tenth = proxy_request_decision(true, 9);
        assert!(!tenth.use_prefer_proxy);
        assert_eq!(tenth.proxy_loads, 10);
        assert_eq!(proxy_preference_after_result(true, 4, false), ProxyDecision {
            use_prefer_proxy: false, proxy_loads: 0
        });
    }
}
