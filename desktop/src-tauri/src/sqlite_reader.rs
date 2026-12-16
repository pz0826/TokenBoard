use rusqlite::{Connection, OpenFlags};
use serde::Deserialize;
use std::path::Path;
use std::time::Duration;

#[derive(Debug, Clone)]
pub struct TraySummary {
    pub today_tokens: f64,
    pub today_cost_usd: f64,
    pub week_tokens: f64,
    pub week_cost_usd: f64,
}

#[derive(Deserialize)]
struct SnapshotEnvelope {
    payload: MenubarPayload,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MenubarPayload {
    today: PeriodStats,
    week: PeriodStats,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PeriodStats {
    tokens: f64,
    cost_usd: f64,
}

/// Reads the raw materialized `menubar_snapshot` JSON string directly from SQLite in read-only mode
/// (<1ms, zero Node process required while Dashboard is closed).
pub fn read_raw_snapshot(db_path: &Path) -> Option<String> {
    if !db_path.exists() {
        return None;
    }
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = Connection::open_with_flags(db_path, flags).ok()?;
    let _ = conn.busy_timeout(Duration::from_millis(1000));

    conn.query_row(
        "SELECT value FROM meta WHERE key = 'menubar_snapshot' LIMIT 1",
        [],
        |row| row.get(0),
    )
    .ok()
}

/// Reads the materialized `menubar_snapshot` JSON directly from SQLite in read-only mode
/// (<1ms, zero Node process required while Dashboard is closed).
pub fn read_summary(db_path: &Path) -> Option<TraySummary> {
    let raw = read_raw_snapshot(db_path)?;
    let env: SnapshotEnvelope = serde_json::from_str(&raw).ok()?;
    Some(TraySummary {
        today_tokens: env.payload.today.tokens,
        today_cost_usd: env.payload.today.cost_usd,
        week_tokens: env.payload.week.tokens,
        week_cost_usd: env.payload.week.cost_usd,
    })
}

pub fn format_compact_tokens(n: f64) -> String {
    if !n.is_finite() || n <= 0.0 {
        return "0".to_string();
    }
    if n >= 1e9 {
        return format!("{:.1}B", n / 1e9);
    }
    if n >= 1e6 {
        return if n >= 100e6 {
            format!("{:.0}M", n / 1e6)
        } else {
            format!("{:.1}M", n / 1e6)
        };
    }
    if n >= 1e3 {
        return format!("{:.0}K", n / 1e3);
    }
    format!("{:.0}", n)
}

pub fn format_compact_usd(n: f64) -> String {
    if !n.is_finite() || n <= 0.0 {
        return "$0.00".to_string();
    }
    if n >= 1000.0 {
        return format!("${:.1}k", n / 1000.0);
    }
    if n >= 100.0 {
        return format!("${:.1}", n);
    }
    format!("${:.2}", n)
}
