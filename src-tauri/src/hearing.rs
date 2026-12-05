// SPDX-License-Identifier: BSD-3-Clause
// Copyright (c) 2026 Kirsikka (GitHub: Tom039224)

//! Headphone listening dose, estimated against WHO-ITU H.870.
//!
//! The Android side only records facts: which app played, through which
//! output, at which volume step, and for how long. Everything that turns those
//! facts into sound pressure lives here:
//!
//! ```text
//! L [dB(A)] ≈ full-scale SPL + programme loudness (LUFS) + volume step (dB)
//! dose [Pa²h] = (20 µPa · 10^(L/20))² · hours
//! ```
//!
//! The full-scale SPL (0 dBFS at maximum volume) is the one number a Bluetooth
//! headphone does not publish. It is derived from the rated sensitivity and an
//! assumed amplifier output, with a trim for calibration.

use serde::{Deserialize, Serialize};

/// Only Spotify is counted: its loudness normalisation is what makes the
/// programme level predictable.
pub const SPOTIFY: &str = "com.spotify.music";

const P0: f64 = 20e-6;
const HOUR_MS: f64 = 3_600_000.0;
const DAY_MS: i64 = 86_400_000;
const WEEK_MS: i64 = 7 * DAY_MS;

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub enum Normalization {
    Quiet,
    Normal,
    Loud,
    Off,
}

impl Normalization {
    /// Spotify's target loudness; with normalisation off, a typical modern
    /// master.
    fn lufs(self) -> f64 {
        match self {
            Normalization::Quiet => -19.0,
            Normalization::Normal => -14.0,
            Normalization::Loud => -11.0,
            Normalization::Off => -9.0,
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub enum LimitMode {
    /// 80 dB(A) for 40 h a week.
    Adult,
    /// 75 dB(A) for 40 h a week.
    Sensitive,
}

impl LimitMode {
    pub fn weekly_limit_pa2h(self) -> f64 {
        match self {
            LimitMode::Adult => 1.6,
            LimitMode::Sensitive => 0.51,
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HearingSettings {
    /// Rated sensitivity, dB SPL at 1 mW (ATH-S300BT: 103).
    pub sensitivity_db_mw: f64,
    /// Assumed amplifier output at 0 dBFS and maximum volume. The default
    /// puts 0 dBFS at ≈ 97 dB(A) for a 103 dB/mW headphone: Pixel 8a's
    /// sound-dose HAL read ≈ 83 dB(A) for Spotify (−14 LUFS) at maximum volume
    /// on an ATH-S300BT. Android's generic CSD assumption is 107 dB(A).
    pub full_scale_mw: f64,
    /// Calibration trim added to the derived full-scale SPL.
    pub trim_db: f64,
    pub normalization: Normalization,
    pub mode: LimitMode,
}

impl Default for HearingSettings {
    fn default() -> Self {
        Self {
            sensitivity_db_mw: 103.0,
            full_scale_mw: 0.25,
            trim_db: 0.0,
            normalization: Normalization::Normal,
            mode: LimitMode::Adult,
        }
    }
}

impl HearingSettings {
    /// SPL of a 0 dBFS signal at maximum volume.
    pub fn full_scale_spl(&self) -> f64 {
        self.sensitivity_db_mw + 10.0 * self.full_scale_mw.log10() + self.trim_db
    }

    pub fn validate(&self) -> Result<(), String> {
        let ok = |v: f64, lo: f64, hi: f64| v.is_finite() && (lo..=hi).contains(&v);
        if !ok(self.sensitivity_db_mw, 70.0, 130.0) {
            return Err("感度は 70〜130 dB/mW の範囲で指定してください".into());
        }
        if !ok(self.full_scale_mw, 0.01, 1000.0) {
            return Err("最大出力は 0.01〜1000 mW の範囲で指定してください".into());
        }
        if !ok(self.trim_db, -30.0, 30.0) {
            return Err("補正値は -30〜+30 dB の範囲で指定してください".into());
        }
        Ok(())
    }

    fn level_db(&self, seg: &Segment) -> Option<f64> {
        attenuation_db(seg).map(|att| self.full_scale_spl() + self.normalization.lufs() + att)
    }
}

/// One stretch of playback with nothing changing, as recorded on Android.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Segment {
    pub start: i64,
    pub end: i64,
    pub pkg: String,
    /// "bluetooth", "wired", "speaker" or "other".
    pub device: String,
    #[serde(default)]
    pub device_name: Option<String>,
    pub index: u32,
    pub max: u32,
    /// `AudioManager.getStreamVolumeDb` for this step, when the device reports one.
    #[serde(default)]
    pub volume_db: Option<f64>,
    /// The segment is still open (playback continues).
    #[serde(default)]
    pub ongoing: bool,
}

impl Segment {
    fn counted(&self) -> bool {
        self.pkg == SPOTIFY && matches!(self.device.as_str(), "bluetooth" | "wired")
    }
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub listener_enabled: bool,
    pub now: i64,
    pub utc_offset_minutes: i32,
    pub segments: Vec<Segment>,
}

/// Attenuation of the media stream at this step, or `None` when muted.
///
/// Bluetooth absolute volume can make `getStreamVolumeDb` report 0 dB at every
/// step, so a 0 dB answer below the top step falls back to Android's default
/// media curve.
fn attenuation_db(seg: &Segment) -> Option<f64> {
    if seg.index == 0 || seg.max == 0 {
        return None;
    }
    let index = seg.index.min(seg.max);
    match seg.volume_db {
        Some(db) if db.is_finite() && (db < -0.05 || index == seg.max) => Some(db.min(0.0)),
        _ => Some(default_curve_db(index as f64 / seg.max as f64 * 100.0)),
    }
}

/// AOSP `DEFAULT_MEDIA_VOLUME_CURVE` (percent of range → dB).
fn default_curve_db(percent: f64) -> f64 {
    const CURVE: [(f64, f64); 4] = [(1.0, -58.0), (20.0, -40.0), (60.0, -17.0), (100.0, 0.0)];
    let p = percent.clamp(CURVE[0].0, 100.0);
    CURVE
        .windows(2)
        .find(|w| p <= w[1].0)
        .map(|w| {
            let ((x0, y0), (x1, y1)) = (w[0], w[1]);
            y0 + (y1 - y0) * (p - x0) / (x1 - x0)
        })
        .unwrap_or(0.0)
}

fn pa2(level_db: f64) -> f64 {
    P0 * P0 * 10f64.powf(level_db / 10.0)
}

/// Hours at `level_db` that use up `budget_pa2h`.
fn hours_for(budget_pa2h: f64, level_db: f64) -> f64 {
    (budget_pa2h / pa2(level_db)).max(0.0)
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Totals {
    pub dose_pa2h: f64,
    /// Share of the weekly limit, in percent.
    pub percent: f64,
    pub hours: f64,
    /// Equivalent continuous level over the listening time.
    pub leq_db: Option<f64>,
}

impl Totals {
    fn add(&mut self, hours: f64, level_db: f64) {
        self.hours += hours;
        self.dose_pa2h += pa2(level_db) * hours;
    }

    fn finish(mut self, limit: f64) -> Self {
        self.percent = self.dose_pa2h / limit * 100.0;
        self.leq_db = (self.hours > 0.0 && self.dose_pa2h > 0.0)
            .then(|| 10.0 * (self.dose_pa2h / self.hours / (P0 * P0)).log10());
        self
    }
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DayTotal {
    /// Local date, `YYYY-MM-DD`.
    pub date: String,
    #[serde(flatten)]
    pub totals: Totals,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Playback {
    pub pkg: String,
    pub device: String,
    pub device_name: Option<String>,
    pub index: u32,
    pub max: u32,
    pub level_db: Option<f64>,
    pub counted: bool,
    pub ongoing: bool,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct HearingReport {
    pub listener_enabled: bool,
    pub settings: HearingSettings,
    pub full_scale_spl: f64,
    pub weekly_limit_pa2h: f64,
    /// Rolling 7 days ending now.
    pub week: Totals,
    /// The last 7 local days, oldest first; today is last.
    pub days: Vec<DayTotal>,
    /// The ongoing playback, or the most recent one.
    pub playback: Option<Playback>,
    /// Hours left in the 7-day budget at the playback's level.
    pub remaining_hours: Option<f64>,
}

pub fn report(snapshot: &Snapshot, settings: &HearingSettings) -> HearingReport {
    let limit = settings.mode.weekly_limit_pa2h();
    let now = snapshot.now;
    let offset_ms = snapshot.utc_offset_minutes as i64 * 60_000;
    let local_day = |ms: i64| (ms + offset_ms).div_euclid(DAY_MS);
    let today = local_day(now);
    let first_day = today - 6;

    let mut week = Totals::default();
    let mut days = vec![Totals::default(); 7];

    for seg in snapshot.segments.iter().filter(|s| s.counted()) {
        let Some(level) = settings.level_db(seg) else {
            continue;
        };
        let end = seg.end.min(now);

        let (ws, we) = (seg.start.max(now - WEEK_MS), end);
        if we > ws {
            week.add((we - ws) as f64 / HOUR_MS, level);
        }

        // Split at local midnights.
        let mut s = seg.start.max((first_day * DAY_MS) - offset_ms);
        while s < end {
            let day = local_day(s);
            let boundary = (day + 1) * DAY_MS - offset_ms;
            let piece_end = end.min(boundary);
            if let Some(bucket) = days.get_mut((day - first_day) as usize) {
                bucket.add((piece_end - s) as f64 / HOUR_MS, level);
            }
            s = piece_end;
        }
    }

    let week = week.finish(limit);
    let days = days
        .into_iter()
        .enumerate()
        .map(|(i, totals)| DayTotal {
            date: civil_date(first_day + i as i64),
            totals: totals.finish(limit),
        })
        .collect();

    let latest = snapshot
        .segments
        .iter()
        .filter(|s| s.pkg == SPOTIFY)
        .max_by_key(|s| (s.ongoing, s.end));
    let playback = latest.map(|seg| Playback {
        pkg: seg.pkg.clone(),
        device: seg.device.clone(),
        device_name: seg.device_name.clone(),
        index: seg.index,
        max: seg.max,
        level_db: settings.level_db(seg),
        counted: seg.counted(),
        ongoing: seg.ongoing,
    });
    let remaining_hours = playback
        .as_ref()
        .filter(|p| p.counted)
        .and_then(|p| p.level_db)
        .map(|level| hours_for(limit - week.dose_pa2h, level));

    HearingReport {
        listener_enabled: snapshot.listener_enabled,
        settings: settings.clone(),
        full_scale_spl: settings.full_scale_spl(),
        weekly_limit_pa2h: limit,
        week,
        days,
        playback,
        remaining_hours,
    }
}

/// Days since 1970-01-01 → `YYYY-MM-DD` (proleptic Gregorian).
fn civil_date(days: i64) -> String {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}")
}

#[cfg(test)]
mod tests {
    use super::*;

    const HOUR: i64 = 3_600_000;
    // 2026-12-05 00:00 UTC
    const MIDNIGHT: i64 = 1_796_428_800_000;

    fn seg(start: i64, end: i64, index: u32, volume_db: Option<f64>) -> Segment {
        Segment {
            start,
            end,
            pkg: SPOTIFY.into(),
            device: "bluetooth".into(),
            device_name: Some("ATH-S300BT".into()),
            index,
            max: 15,
            volume_db,
            ongoing: false,
        }
    }

    fn snapshot(now: i64, segments: Vec<Segment>) -> Snapshot {
        Snapshot {
            listener_enabled: true,
            now,
            utc_offset_minutes: 0,
            segments,
        }
    }

    fn close(a: f64, b: f64) -> bool {
        (a - b).abs() < 1e-6
    }

    #[test]
    fn who_reference_point() {
        // 80 dB(A) for 40 h is exactly the adult weekly limit.
        assert!((pa2(80.0) * 40.0 - 1.6).abs() < 1e-3);
        assert!((hours_for(1.6, 83.0) - 20.0).abs() < 0.1);
    }

    #[test]
    fn full_scale_from_rated_values() {
        let s = HearingSettings::default();
        assert!((s.full_scale_spl() - 96.98).abs() < 0.01);
        let calibrated = HearingSettings { trim_db: -3.0, ..s };
        assert!((calibrated.full_scale_spl() - 93.98).abs() < 0.01);
    }

    #[test]
    fn level_adds_loudness_and_volume() {
        let s = HearingSettings::default();
        let level = s.level_db(&seg(0, 1, 10, Some(-12.0))).unwrap();
        assert!((level - (96.98 - 14.0 - 12.0)).abs() < 0.01);
    }

    #[test]
    fn muted_and_zero_reports() {
        assert!(attenuation_db(&seg(0, 1, 0, None)).is_none());
        // 0 dB below the top step is not trusted.
        let fallback = attenuation_db(&seg(0, 1, 9, Some(0.0))).unwrap();
        assert!(close(fallback, default_curve_db(60.0)));
        assert!(close(attenuation_db(&seg(0, 1, 15, Some(0.0))).unwrap(), 0.0));
    }

    #[test]
    fn default_curve_matches_aosp_points() {
        assert!(close(default_curve_db(1.0), -58.0));
        assert!(close(default_curve_db(60.0), -17.0));
        assert!(close(default_curve_db(100.0), 0.0));
        assert!(close(default_curve_db(40.0), -28.5));
        assert!(close(default_curve_db(0.0), -58.0));
    }

    #[test]
    fn only_spotify_on_headphones_counts() {
        let mut speaker = seg(MIDNIGHT, MIDNIGHT + HOUR, 10, Some(-10.0));
        speaker.device = "speaker".into();
        let mut other_app = seg(MIDNIGHT, MIDNIGHT + HOUR, 10, Some(-10.0));
        other_app.pkg = "com.example.player".into();
        let r = report(
            &snapshot(MIDNIGHT + 2 * HOUR, vec![speaker, other_app]),
            &HearingSettings::default(),
        );
        assert_eq!(r.week.hours, 0.0);
        assert!(r.week.leq_db.is_none());
    }

    #[test]
    fn week_and_days_split_at_midnight() {
        // 23:00 → 01:00 across a UTC midnight, at a level of exactly 80 dB.
        let s = HearingSettings::default();
        let att = 80.0 - s.full_scale_spl() + 14.0;
        let r = report(
            &snapshot(
                MIDNIGHT + 2 * HOUR,
                vec![seg(MIDNIGHT - HOUR, MIDNIGHT + HOUR, 10, Some(att))],
            ),
            &s,
        );
        assert!(close(r.week.hours, 2.0));
        assert!((r.week.leq_db.unwrap() - 80.0).abs() < 1e-6);
        assert!((r.week.percent - 5.0).abs() < 0.01);
        assert_eq!(r.days.len(), 7);
        assert_eq!(r.days[6].date, "2026-12-05");
        assert_eq!(r.days[5].date, "2026-12-04");
        assert!(close(r.days[5].totals.hours, 1.0));
        assert!(close(r.days[6].totals.hours, 1.0));
        // 38 h left at 80 dB.
        assert!((r.remaining_hours.unwrap() - 38.0).abs() < 0.01);
    }

    #[test]
    fn rolling_week_drops_old_listening() {
        let old = seg(MIDNIGHT - 8 * 24 * HOUR, MIDNIGHT - 8 * 24 * HOUR + HOUR, 10, Some(-12.0));
        let r = report(&snapshot(MIDNIGHT, vec![old]), &HearingSettings::default());
        assert_eq!(r.week.hours, 0.0);
        assert!(r.days.iter().all(|d| d.totals.hours == 0.0));
    }

    #[test]
    fn local_offset_moves_day_boundary() {
        // 15:30–16:30 UTC is 00:30–01:30 on the next day in JST.
        let start = MIDNIGHT + 15 * HOUR + HOUR / 2;
        let mut snap = snapshot(start + 2 * HOUR, vec![seg(start, start + HOUR, 10, Some(-12.0))]);
        snap.utc_offset_minutes = 9 * 60;
        let r = report(&snap, &HearingSettings::default());
        assert_eq!(r.days[6].date, "2026-12-06");
        assert!(close(r.days[6].totals.hours, 1.0));
    }

    #[test]
    fn ongoing_segment_is_the_playback() {
        let mut live = seg(MIDNIGHT, MIDNIGHT + HOUR, 12, Some(-6.0));
        live.ongoing = true;
        let r = report(
            &snapshot(MIDNIGHT + HOUR, vec![seg(MIDNIGHT - 3 * HOUR, MIDNIGHT - 2 * HOUR, 5, None), live]),
            &HearingSettings::default(),
        );
        let p = r.playback.unwrap();
        assert!(p.ongoing);
        assert_eq!(p.index, 12);
    }

    #[test]
    fn rejects_out_of_range_settings() {
        let bad = HearingSettings {
            full_scale_mw: 0.0,
            ..HearingSettings::default()
        };
        assert!(bad.validate().is_err());
        assert!(HearingSettings::default().validate().is_ok());
    }

    #[test]
    fn civil_dates() {
        assert_eq!(civil_date(0), "1970-01-01");
        assert_eq!(civil_date(MIDNIGHT / DAY_MS), "2026-12-05");
        assert_eq!(civil_date(-1), "1969-12-31");
    }
}
