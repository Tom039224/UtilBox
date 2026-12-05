// SPDX-License-Identifier: BSD-3-Clause
// Copyright (c) 2026 Kirsikka (GitHub: Tom039224)

import { useCallback, useEffect, useRef, useState } from "react";
import { BellRing, Loader2, RefreshCw } from "lucide-react";
import {
  api,
  errorMessage,
  type HearingDay,
  type HearingPlayback,
  type HearingReport,
  type HearingSettings,
  type LimitMode,
  type Normalization,
} from "../lib/api";
import { InlineAlert } from "../components/ProgressPanel";
import { PageHeader } from "../components/PageHeader";

const REFRESH_MS = 30_000;
/** The meter runs to 125% so the 100% line sits inside it. */
const METER_MAX = 125;
/** Android's CSD assumption: 0 dBFS ≈ 107 dB(A) (110 dB offset − 3 dB, from IEC 62368-1). */
const ANDROID_FULL_SCALE_SPL = 107;

const NORMALIZATIONS: { id: Normalization; label: string; lufs: string }[] = [
  { id: "quiet", label: "Quiet", lufs: "−19 LUFS" },
  { id: "normal", label: "Normal", lufs: "−14 LUFS" },
  { id: "loud", label: "Loud", lufs: "−11 LUFS" },
  { id: "off", label: "オフ", lufs: "≈ −9 LUFS" },
];

const MODES: { id: LimitMode; label: string; limit: string }[] = [
  { id: "adult", label: "大人", limit: "1.6 Pa²h" },
  { id: "sensitive", label: "敏感", limit: "0.51 Pa²h" },
];

const DEVICE_LABEL: Record<string, string> = {
  bluetooth: "Bluetooth",
  wired: "有線",
  speaker: "本体スピーカー",
  other: "その他の出力",
};

const WEEKDAYS = ["日", "月", "火", "水", "木", "金", "土"];

interface Form {
  sensitivityDbMw: string;
  fullScaleMw: string;
  trimDb: string;
  normalization: Normalization;
  mode: LimitMode;
}

function toForm(s: HearingSettings): Form {
  return {
    sensitivityDbMw: String(s.sensitivityDbMw),
    fullScaleMw: String(s.fullScaleMw),
    trimDb: String(s.trimDb),
    normalization: s.normalization,
    mode: s.mode,
  };
}

function parseForm(form: Form): HearingSettings | null {
  const num = (v: string) => (v.trim() === "" ? NaN : Number(v));
  const settings = {
    sensitivityDbMw: num(form.sensitivityDbMw),
    fullScaleMw: num(form.fullScaleMw),
    trimDb: num(form.trimDb),
    normalization: form.normalization,
    mode: form.mode,
  };
  if (![settings.sensitivityDbMw, settings.fullScaleMw, settings.trimDb].every(Number.isFinite)) {
    return null;
  }
  return settings;
}

function sameSettings(a: HearingSettings, b: HearingSettings): boolean {
  return (
    a.sensitivityDbMw === b.sensitivityDbMw &&
    a.fullScaleMw === b.fullScaleMw &&
    a.trimDb === b.trimDb &&
    a.normalization === b.normalization &&
    a.mode === b.mode
  );
}

const fixed = (value: number | null | undefined, digits = 1) =>
  value === null || value === undefined || !Number.isFinite(value) ? "—" : value.toFixed(digits);

function dayLabel(date: string): { md: string; weekday: string } {
  const [y, m, d] = date.split("-").map(Number);
  const local = new Date(y, (m || 1) - 1, d || 1);
  return { md: `${m}/${d}`, weekday: WEEKDAYS[local.getDay()] ?? "" };
}

function clockTime(date: Date): string {
  return `${date.getHours()}:${String(date.getMinutes()).padStart(2, "0")}`;
}

export function HearingPage({ active }: { active: boolean }) {
  const [report, setReport] = useState<HearingReport | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const [form, setForm] = useState<Form | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [accessError, setAccessError] = useState<string | null>(null);
  const dirtyRef = useRef(false);

  const applyReport = useCallback((next: HearingReport, resetForm = false) => {
    setReport(next);
    setUpdatedAt(new Date());
    // Never overwrite numbers the user is in the middle of editing.
    if (resetForm || !dirtyRef.current) setForm(toForm(next.settings));
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      applyReport(await api.hearingReport());
      setLoadError(null);
    } catch (e) {
      setLoadError(errorMessage(e));
    } finally {
      setLoading(false);
    }
  }, [applyReport]);

  useEffect(() => {
    if (!active) {
      setConfirmClear(false);
      return;
    }
    load();
    const timer = window.setInterval(load, REFRESH_MS);
    // Coming back from the system's notification-access screen.
    const onVisible = () => {
      if (document.visibilityState === "visible") load();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [active, load]);

  const parsed = form ? parseForm(form) : null;
  const dirty = Boolean(report && form && (!parsed || !sameSettings(parsed, report.settings)));
  dirtyRef.current = dirty;
  const previewSpl =
    parsed && parsed.fullScaleMw > 0
      ? parsed.sensitivityDbMw + 10 * Math.log10(parsed.fullScaleMw) + parsed.trimDb
      : null;

  const edit = (patch: Partial<Form>) => {
    setForm((prev) => (prev ? { ...prev, ...patch } : prev));
    setSaved(false);
  };

  /** Solves the max output so that the derived full-scale SPL lands on Android's assumption. */
  const matchAndroid = () => {
    if (!parsed) return;
    const mw = 10 ** ((ANDROID_FULL_SCALE_SPL - parsed.sensitivityDbMw - parsed.trimDb) / 10);
    edit({ fullScaleMw: String(Number(mw.toPrecision(3))) });
  };

  const save = async () => {
    if (!parsed || saving) {
      if (!parsed) setSaveError("数値を入力してください");
      return;
    }
    setSaving(true);
    setSaveError(null);
    setSaved(false);
    try {
      applyReport(await api.setHearingSettings(parsed), true);
      setSaved(true);
    } catch (e) {
      setSaveError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  };

  const resetForm = () => {
    if (!report) return;
    setForm(toForm(report.settings));
    setSaveError(null);
    setSaved(false);
  };

  const openAccess = async () => {
    setAccessError(null);
    try {
      await api.openHearingAccess();
    } catch (e) {
      setAccessError(errorMessage(e));
    }
  };

  const clearLog = async () => {
    if (clearing) return;
    setClearing(true);
    try {
      applyReport(await api.clearHearingLog());
      setConfirmClear(false);
      setLoadError(null);
    } catch (e) {
      setLoadError(errorMessage(e));
    } finally {
      setClearing(false);
    }
  };

  return (
    <section className="sheet" hidden={!active}>
      <PageHeader
        title="聴取量"
        description="Spotify をヘッドホンで聴いた音量と時間から、WHO の週あたりの目安に対する聴取量を推定します。"
        meta={
          <>
            {updatedAt && <span className="num">{clockTime(updatedAt)} 更新</span>}
            <button
              type="button"
              className="btn btn--quiet btn--sm"
              onClick={load}
              disabled={loading}
            >
              <RefreshCw size={14} className={loading ? "spin" : undefined} aria-hidden="true" />
              更新
            </button>
          </>
        }
      />

      <div className="hearing">
        <div className="stack alerts">
          {loadError && (
            <InlineAlert variant="error" onClose={() => setLoadError(null)}>
              {loadError}
            </InlineAlert>
          )}
        </div>

        {report && !report.listenerEnabled && (
          <section className="panel hearing-access" aria-labelledby="hearing-access">
            <div className="panel__head">
              <h2 className="panel__title" id="hearing-access">
                通知へのアクセスが必要です
              </h2>
            </div>
            <div className="panel__body">
              <p className="hearing-text">
                Spotify の再生状態（再生中かどうか・出力先・音量）は、通知へのアクセスを通じて読み取ります。
                通知の内容（曲名やメッセージ）は保存しません。
              </p>
              <div className="hearing-access__action">
                <button type="button" className="btn btn--primary" onClick={openAccess}>
                  <BellRing size={16} aria-hidden="true" />
                  通知へのアクセスを許可
                </button>
              </div>
              <p className="field__note">
                Android 13 以降で APK を直接インストールした場合、許可がグレーアウトしていることがあります。
                先に「アプリ情報」→ 右上の ⋮ →「制限付き設定を許可」を選んでください。
              </p>
              {accessError && (
                <InlineAlert variant="error" onClose={() => setAccessError(null)}>
                  {accessError}
                </InlineAlert>
              )}
            </div>
          </section>
        )}

        <div className="hearing-grid">
          <div className="hearing-col">
            <Summary report={report} />
            <Days report={report} />
          </div>

          <div className="hearing-col">
            <Playback playback={report?.playback ?? null} />

            <section className="panel" aria-labelledby="hearing-settings">
              <div className="panel__head">
                <h2 className="panel__title" id="hearing-settings">
                  推定の設定
                </h2>
                <span className="panel__meta">ATH-S300BT 想定</span>
              </div>
              <div className="panel__body">
                {form ? (
                  <>
                    <div className="hearing-fields">
                      <NumberField
                        id="hearing-sens"
                        label="感度"
                        unit="dB/mW"
                        value={form.sensitivityDbMw}
                        step="0.5"
                        onChange={(v) => edit({ sensitivityDbMw: v })}
                      />
                      <NumberField
                        id="hearing-mw"
                        label="最大出力"
                        unit="mW"
                        value={form.fullScaleMw}
                        step="0.5"
                        onChange={(v) => edit({ fullScaleMw: v })}
                      />
                      <NumberField
                        id="hearing-trim"
                        label="補正"
                        unit="dB"
                        value={form.trimDb}
                        step="0.5"
                        signed
                        onChange={(v) => edit({ trimDb: v })}
                      />
                    </div>
                    <p className="hearing-derived">
                      <span className="hearing-derived__key">最大音量・0 dBFS 時</span>
                      <span className="mono">≈ {fixed(previewSpl)} dB SPL</span>
                    </p>
                    <div className="hearing-actions">
                      <button
                        type="button"
                        className="btn btn--quiet btn--sm"
                        onClick={matchAndroid}
                        disabled={!parsed}
                      >
                        Android の想定（{ANDROID_FULL_SCALE_SPL} dB）に合わせる
                      </button>
                    </div>
                    <p className="field__note">
                      Android 自身の聴取量計算は、IEC 62368-1 に基づき 0 dBFS ≈ {ANDROID_FULL_SCALE_SPL} dB(A) と仮定しています。
                      初期値（103 dB/mW・2.5 mW）はこれに合わせた値です。実測で補正するまでは、この想定に揃えておくのが無難です。
                    </p>

                    <div className="field">
                      <span className="field__label" id="hearing-norm-label">
                        Spotify の音量の自動調整
                      </span>
                      <div className="seg seg--stacked" role="group" aria-labelledby="hearing-norm-label">
                        {NORMALIZATIONS.map((item) => (
                          <button
                            key={item.id}
                            type="button"
                            className="seg__btn"
                            aria-pressed={form.normalization === item.id}
                            onClick={() => edit({ normalization: item.id })}
                          >
                            <span className="seg__main">{item.label}</span>
                            <span className="seg__sub">{item.lufs}</span>
                          </button>
                        ))}
                      </div>
                      <p className="field__note">
                        Spotify の設定はアプリから読み取れません。Spotify の「設定 → 再生 → 音量レベル」と同じものを選んでください。
                      </p>
                    </div>

                    <div className="field">
                      <span className="field__label" id="hearing-mode-label">
                        週あたりの上限
                      </span>
                      <div className="seg seg--stacked" role="group" aria-labelledby="hearing-mode-label">
                        {MODES.map((item) => (
                          <button
                            key={item.id}
                            type="button"
                            className="seg__btn"
                            aria-pressed={form.mode === item.id}
                            onClick={() => edit({ mode: item.id })}
                          >
                            <span className="seg__main">{item.label}</span>
                            <span className="seg__sub">{item.limit}</span>
                          </button>
                        ))}
                      </div>
                      <p className="field__note">
                        大人は 80 dB(A) を週 40 時間、敏感は 75 dB(A) を週 40 時間に相当します。子どもや耳を守りたいときは敏感を選んでください。
                      </p>
                    </div>

                    {saveError && (
                      <InlineAlert variant="error" onClose={() => setSaveError(null)}>
                        {saveError}
                      </InlineAlert>
                    )}
                    {saved && !dirty && (
                      <InlineAlert variant="success" onClose={() => setSaved(false)}>
                        設定を保存しました。
                      </InlineAlert>
                    )}

                    <div className="hearing-actions">
                      <button
                        type="button"
                        className="btn btn--primary"
                        onClick={save}
                        disabled={!dirty || saving}
                      >
                        {saving && <Loader2 size={16} className="spin" aria-hidden="true" />}
                        {saving ? "保存中…" : "保存"}
                      </button>
                      {dirty && (
                        <button type="button" className="btn btn--quiet" onClick={resetForm} disabled={saving}>
                          元に戻す
                        </button>
                      )}
                    </div>
                  </>
                ) : (
                  <p className="muted hearing-text">読み込んでいます…</p>
                )}
              </div>
            </section>

            <section className="panel panel--plain" aria-labelledby="hearing-method">
              <div className="panel__head">
                <h2 className="panel__title" id="hearing-method">
                  推定のしかた
                </h2>
                <span className="panel__meta">±5 dB 程度</span>
              </div>
              <div className="panel__body hearing-method">
                <p className="hearing-formula mono">
                  L ≈ 0 dBFS 時の SPL + 曲のラウドネス + 音量段階の減衰
                </p>
                <ul className="hearing-notes">
                  <li>曲のラウドネスは Spotify の目標値（自動調整オフ時は一般的な曲の値）とみなします。</li>
                  <li>音量段階の減衰は Android の標準の音量カーブ（Android 自身の計算と同じ値）、最大音量時の音圧は設定の「最大出力」から求めた値を仮定しています。</li>
                  <li>
                    耳元の音圧で計算するため、WHO の拡散音場基準より厳しめ（多めに出る）の値になります。
                  </li>
                  <li>機種や曲によって ±5 dB 程度ずれます。目安としてご利用ください。</li>
                </ul>
              </div>
            </section>
          </div>
        </div>

        <div className="hearing-foot">
          {confirmClear ? (
            <div className="hearing-confirm" role="group" aria-label="記録の消去">
              <span className="hearing-confirm__text">記録をすべて消去しますか？ 元に戻せません。</span>
              <span className="hearing-confirm__actions">
                <button
                  type="button"
                  className="btn btn--sm hearing-confirm__yes"
                  onClick={clearLog}
                  disabled={clearing}
                >
                  {clearing ? "消去中…" : "消去する"}
                </button>
                <button
                  type="button"
                  className="btn btn--quiet btn--sm"
                  onClick={() => setConfirmClear(false)}
                  disabled={clearing}
                >
                  やめる
                </button>
              </span>
            </div>
          ) : (
            <button
              type="button"
              className="btn btn--quiet btn--sm"
              onClick={() => setConfirmClear(true)}
              disabled={!report}
            >
              記録を消去
            </button>
          )}
        </div>
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------ */

function Summary({ report }: { report: HearingReport | null }) {
  const week = report?.week;
  const percent = week?.percent ?? 0;
  const over = percent >= 100;
  const fill = Math.min(percent, METER_MAX) / METER_MAX;
  const limitAt = (100 / METER_MAX) * 100;

  let remaining: string;
  if (!report) remaining = "—";
  else if (report.remainingHours === null) remaining = "再生中の音量が分かると、残り時間を表示します。";
  else if (report.remainingHours <= 0) remaining = "今週の上限に達しています。";
  else remaining = `今の音量ならあと ${fixed(report.remainingHours)} 時間`;

  return (
    <section
      className={over ? "panel hearing-summary is-over" : "panel hearing-summary"}
      aria-labelledby="hearing-summary"
    >
      <div className="panel__head">
        <h2 className="panel__title" id="hearing-summary">
          直近 7 日の聴取量
        </h2>
        <span className="panel__meta">週の上限に対して</span>
      </div>
      <div className="panel__body">
        <p className="hearing-figure">
          <span className="hearing-figure__value">{report ? fixed(percent, percent >= 100 ? 0 : 1) : "—"}</span>
          <span className="hearing-figure__unit">%</span>
        </p>

        <div className="hearing-meter">
          <div
            className="hearing-meter__track"
            role="meter"
            aria-label="週の上限に対する聴取量"
            aria-valuemin={0}
            aria-valuemax={METER_MAX}
            aria-valuenow={Math.round(Math.min(percent, METER_MAX))}
            aria-valuetext={`${fixed(percent)}%`}
          >
            <div className="hearing-meter__fill" style={{ width: `${fill * 100}%` }} />
            {over && (
              <div
                className="hearing-meter__over"
                style={{ left: `${limitAt}%`, width: `${fill * 100 - limitAt}%` }}
              />
            )}
            <div className="hearing-meter__limit" style={{ left: `${limitAt}%` }} />
          </div>
          <div className="hearing-meter__scale mono" aria-hidden="true">
            <span style={{ left: "0%" }}>0</span>
            <span style={{ left: `${(50 / METER_MAX) * 100}%` }}>50</span>
            <span className="hearing-meter__scale-limit" style={{ left: `${limitAt}%` }}>
              100%
            </span>
          </div>
        </div>

        <p className="hearing-remaining">{remaining}</p>

        <dl className="hearing-stats">
          <div className="hearing-stat">
            <dt>音のエネルギー</dt>
            <dd>
              <span className="mono">{fixed(week?.dosePa2h, 2)}</span>
              <span className="hearing-stat__unit"> / {report ? report.weeklyLimitPa2h : "—"} Pa²h</span>
            </dd>
          </div>
          <div className="hearing-stat">
            <dt>聴取時間</dt>
            <dd>
              <span className="mono">{fixed(week?.hours)}</span>
              <span className="hearing-stat__unit"> 時間</span>
            </dd>
          </div>
          <div className="hearing-stat">
            <dt>平均音量 (Leq)</dt>
            <dd>
              <span className="mono">{fixed(week?.leqDb)}</span>
              <span className="hearing-stat__unit"> dB(A)</span>
            </dd>
          </div>
        </dl>
      </div>
    </section>
  );
}

function Playback({ playback }: { playback: HearingPlayback | null }) {
  const kind = playback ? (DEVICE_LABEL[playback.device] ?? playback.device) : "";
  const app = playback?.pkg === "com.spotify.music" ? "Spotify" : playback?.pkg;

  return (
    <section className="panel" aria-labelledby="hearing-playback">
      <div className="panel__head">
        <h2 className="panel__title" id="hearing-playback">
          {app ?? "Spotify"} の再生
        </h2>
        {playback &&
          (playback.ongoing ? (
            <span className="tag tag--solid">再生中</span>
          ) : (
            <span className="panel__meta">最後の再生</span>
          ))}
      </div>
      <div className="panel__body">
        {playback ? (
          <dl className="settings-spec hearing-spec">
            <div className="settings-spec__row">
              <dt className="settings-spec__key">出力先</dt>
              <dd className="settings-spec__value">
                {playback.deviceName ? (
                  <>
                    {playback.deviceName}
                    <span className="muted"> · {kind}</span>
                  </>
                ) : (
                  kind
                )}
              </dd>
            </div>
            <div className="settings-spec__row">
              <dt className="settings-spec__key">音量</dt>
              <dd className="settings-spec__value mono">
                {playback.index} / {playback.max}
              </dd>
            </div>
            <div className="settings-spec__row">
              <dt className="settings-spec__key">推定音量</dt>
              <dd className="settings-spec__value">
                {playback.levelDb === null ? (
                  <span className="muted">ミュート</span>
                ) : (
                  <span className="mono hearing-level">{fixed(playback.levelDb)} dB(A)</span>
                )}
              </dd>
            </div>
            <div className="settings-spec__row">
              <dt className="settings-spec__key">集計</dt>
              <dd className="settings-spec__value">
                {playback.counted ? (
                  "対象"
                ) : (
                  <span className="hearing-excluded">
                    集計対象外
                    <span className="muted">
                      {" "}
                      — {playback.device === "speaker" ? "スピーカー出力は" : "ヘッドホン以外の出力は"}数えません
                    </span>
                  </span>
                )}
              </dd>
            </div>
          </dl>
        ) : (
          <p className="muted hearing-text">
            Spotify の再生はまだ記録されていません。Bluetooth か有線のヘッドホンで再生すると集計されます。
          </p>
        )}
      </div>
    </section>
  );
}

function Days({ report }: { report: HearingReport | null }) {
  const days: HearingDay[] = report?.days ?? [];
  // A daily share of 1/7 spends the weekly budget evenly.
  const even = 100 / 7;
  const scale = Math.max(even * 1.5, ...days.map((day) => day.percent));

  return (
    <section className="panel" aria-labelledby="hearing-days">
      <div className="panel__head">
        <h2 className="panel__title" id="hearing-days">
          日ごとの記録
        </h2>
        <span className="panel__meta hearing-days__legend">
          <span className="hearing-days__tick-mark" aria-hidden="true" />1 日の目安 {fixed(even)}%
        </span>
      </div>
      {days.length === 0 ? (
        <div className="panel__body">
          <p className="muted hearing-text">記録はまだありません。</p>
        </div>
      ) : (
        <ol className="hearing-days">
          {days.map((day, i) => {
            const { md, weekday } = dayLabel(day.date);
            const today = i === days.length - 1;
            return (
              <li className={today ? "hearing-day is-today" : "hearing-day"} key={day.date}>
                <span className="hearing-day__date">
                  <span className="mono">{md}</span>
                  <span className="hearing-day__wd">{today ? "今日" : weekday}</span>
                </span>
                <span className="hearing-day__bar" aria-hidden="true">
                  <span
                    className="hearing-day__fill"
                    style={{ width: `${Math.min(day.percent / scale, 1) * 100}%` }}
                  />
                  <span className="hearing-day__tick" style={{ left: `${(even / scale) * 100}%` }} />
                </span>
                <span className="hearing-day__hours mono">
                  {day.hours > 0 ? `${fixed(day.hours)} h` : "—"}
                </span>
                <span className="hearing-day__pct mono">
                  {day.hours > 0 ? `${fixed(day.percent)}%` : ""}
                </span>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}

function NumberField({
  id,
  label,
  unit,
  value,
  step,
  signed = false,
  onChange,
}: {
  id: string;
  label: string;
  unit: string;
  value: string;
  step: string;
  /** Leave the platform's numeric keyboard alone so it keeps a minus key. */
  signed?: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <div className="field">
      <label className="field__label" htmlFor={id}>
        {label}
      </label>
      <span className="hearing-input">
        <input
          id={id}
          className="input input--mono"
          type="number"
          inputMode={signed ? undefined : "decimal"}
          step={step}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
        <span className="hearing-input__unit mono">{unit}</span>
      </span>
    </div>
  );
}
