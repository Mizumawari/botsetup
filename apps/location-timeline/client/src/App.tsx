import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim } from "@hatch/space-sdk/client";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";
import { mountPlaceListMap } from "./map_helpers.mjs";
import { StayPillars3D, type PillarPlace } from "./Pillars3D";
import {
jstDateOf,
parseTimelineExport,
type ParseResult,
} from "./importParser";

type DayData = ApiResponse<typeof api, "getDay">;
type DaySegment = DayData["segments"][number];
type StatusData = ApiResponse<typeof api, "getStatus">;
type DayQuality = ApiResponse<typeof api, "listDays">["days"][number]["quality"];
type PlaceHistoryData = ApiResponse<typeof api, "getPlaceHistory">;
type YearHeatData = ApiResponse<typeof api, "getYearHeatmap">;

const FIELDS = actionFields<typeof Actions>();

const QUALITY_LABELS: Record<DayQuality, string> = {
  complete: "記録がそろっている日",
  partial: "記録が一部の日",
  missing: "ポイント記録がない日",
  backfilled: "取り込みで埋まった日",
};

const ACTIVITY_LABELS: Record<string, string> = {
  WALKING: "徒歩",
  CYCLING: "自転車",
  RUNNING: "ランニング",
  IN_PASSENGER_VEHICLE: "車",
  IN_TRAIN: "電車",
  IN_BUS: "バス",
  IN_SUBWAY: "地下鉄",
  IN_TRAM: "路面電車",
  IN_FERRY: "船",
  IN_TAXI: "タクシー",
  MOTORCYCLING: "バイク",
  FLYING: "飛行機",
  STILL: "滞在",
  UNKNOWN: "移動",
};

const timeFmt = new Intl.DateTimeFormat("ja-JP", {
  timeZone: "Asia/Tokyo",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});
const weekdayFmt = new Intl.DateTimeFormat("ja-JP", {
  timeZone: "Asia/Tokyo",
  weekday: "short",
});
const monthDayFmt = new Intl.DateTimeFormat("ja-JP", {
  timeZone: "Asia/Tokyo",
  month: "long",
  day: "numeric",
});

function fmtTime(iso: string): string {
  return timeFmt.format(new Date(iso));
}

function fmtDuration(startIso: string, endIso: string): string {
  const minutes = Math.max(
    0,
    Math.round((Date.parse(endIso) - Date.parse(startIso)) / 60000),
  );
  if (minutes < 60) return `${minutes}分`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours}時間` : `${hours}時間${rest}分`;
}

function fmtDistance(m: number): string {
  if (m >= 1000) return `${(m / 1000).toFixed(1)} km`;
  return `${Math.round(m)} m`;
}

// Downscale a picked photo to at most 1600px on the long side and re-encode
// as JPEG, so uploads stay small enough for one action call.
async function fileToPhotoPayload(
  file: File,
): Promise<{ dataBase64: string; mimeType: "image/jpeg" }> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("image load failed"));
      el.src = objectUrl;
    });
    const maxSide = 1600;
    const scale = Math.min(
      1,
      maxSide / Math.max(img.naturalWidth, img.naturalHeight),
    );
    const width = Math.max(1, Math.round(img.naturalWidth * scale));
    const height = Math.max(1, Math.round(img.naturalHeight * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx2d = canvas.getContext("2d");
    if (!ctx2d) throw new Error("canvas unavailable");
    ctx2d.drawImage(img, 0, 0, width, height);
    const dataUrl = canvas.toDataURL("image/jpeg", 0.85);
    const base64 = dataUrl.split(",")[1];
    if (!base64) throw new Error("encode failed");
    return { dataBase64: base64, mimeType: "image/jpeg" as const };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

function shiftDate(date: string, days: number): string {
  const [y = 1970, m = 1, d = 1] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

function shiftMonth(date: string, delta: number): string {
  const [y = 2026, m = 11] = date.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return d.toISOString().slice(0, 10);
}

function fmtMinutes(total: number): string {
  if (total < 60) return `${total}分`;
  const h = Math.floor(total / 60);
  const rest = total % 60;
  return rest === 0 ? `${h}時間` : `${h}時間${rest}分`;
}

function monthLabel(month: string): string {
  const [y = 2026, m = 11] = month.split("-").map(Number);
  return `${y}年${m}月`;
}

function activityLabel(type: string | null): string {
  if (!type) return "移動";
  return ACTIVITY_LABELS[type] ?? "移動";
}

function fmtElapsed(iso: string, nowMs: number): string {
  const minutes = Math.max(0, Math.floor((nowMs - Date.parse(iso)) / 60000));
  if (minutes < 1) return "たった今";
  if (minutes < 60) return `${minutes}分前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    const rest = minutes % 60;
    return rest === 0 ? `${hours}時間前` : `${hours}時間${rest}分前`;
  }
  const days = Math.floor(hours / 24);
  const restH = hours % 24;
  return restH === 0 ? `${days}日前` : `${days}日${restH}時間前`;
}

const ATTEMPT_RESULT_LABELS: Record<string, string> = {
  ok: "成功",
  no_location: "位置が取れなかった",
  stale: "古い位置しか返らなかった",
  error: "エラー",
};

// Shared palette for place categories (day dial, year heatmap, 3D pillars).
const CATEGORY_COLORS = [
  "#b3402a",
  "#2f6f9f",
  "#3d9970",
  "#c98a1e",
  "#7a5ba6",
  "#4a7a8c",
];
const OTHER_COLOR = "#98a0a8";
const MOVE_COLOR = "#5b84b8";

function categoryColor(name: string, orderedNames: string[]): string {
  if (name === "移動") return MOVE_COLOR;
  if (name === "その他") return OTHER_COLOR;
  const idx = orderedNames.indexOf(name);
  return (
    CATEGORY_COLORS[(idx >= 0 ? idx : 0) % CATEGORY_COLORS.length] ??
    OTHER_COLOR
  );
}

/** 「8か月ぶり」のような再訪の間隔表現。 */
function gapLabel(gapDays: number): string {
  if (gapDays <= 1) return "前日から続けて";
  if (gapDays < 30) return `${gapDays}日ぶり`;
  if (gapDays < 365) {
    return `${Math.max(1, Math.round(gapDays / 30.44))}か月ぶり`;
  }
  const years = Math.round((gapDays / 365.25) * 10) / 10;
  return `${Number.isInteger(years) ? years.toFixed(0) : years}年ぶり`;
}

function polarPoint(
  cx: number,
  cy: number,
  r: number,
  deg: number,
): [number, number] {
  const rad = (deg * Math.PI) / 180;
  return [cx + r * Math.cos(rad), cy + r * Math.sin(rad)];
}

function wedgePath(
  cx: number,
  cy: number,
  rOuter: number,
  rInner: number,
  a0: number,
  a1: number,
): string {
  const [x0, y0] = polarPoint(cx, cy, rOuter, a0);
  const [x1, y1] = polarPoint(cx, cy, rOuter, a1);
  const [x2, y2] = polarPoint(cx, cy, rInner, a1);
  const [x3, y3] = polarPoint(cx, cy, rInner, a0);
  return `M ${x0.toFixed(1)} ${y0.toFixed(1)} A ${rOuter} ${rOuter} 0 0 1 ${x1.toFixed(1)} ${y1.toFixed(1)} L ${x2.toFixed(1)} ${y2.toFixed(1)} A ${rInner} ${rInner} 0 0 0 ${x3.toFixed(1)} ${y3.toFixed(1)} Z`;
}

function StatusBand({ status }: { status: StatusData }) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);

  const ageMs = status.lastPointAt
    ? nowMs - Date.parse(status.lastPointAt)
    : null;
  const danger =
    (ageMs !== null && ageMs > 6 * 60 * 60 * 1000) ||
    status.consecutiveFailures >= 3;
  const warn = !danger && ageMs !== null && ageMs > 2 * 60 * 60 * 1000;
  const level = danger ? "danger" : warn ? "warn" : "ok";
  const lastGap = status.recentGaps[status.recentGaps.length - 1];

  return (
    <section
      aria-label="位置取得の状態"
      className={`status-band status-band--${level} rounded-[var(--radius)] border px-4 py-3`}
    >
      <p className="text-sm font-medium leading-relaxed">
        {status.lastPointAt ? (
          <>
            最終取得 {fmtTime(status.lastPointAt)}（
            {fmtElapsed(status.lastPointAt, nowMs)}）
            {status.lastPointSource === "import" && "・取り込み分"}
            {" ・ "}今日 {status.todayPoints}/{status.todayExpected}点
          </>
        ) : (
          "まだ位置の記録がありません"
        )}
      </p>
      <p className="mt-0.5 text-xs leading-relaxed text-[var(--dim)]">
        {status.lastAttempt ? (
          <>
            最後の取得試行 {fmtTime(status.lastAttempt.attemptedAt)}：
            {ATTEMPT_RESULT_LABELS[status.lastAttempt.result] ??
              status.lastAttempt.result}
            {status.lastAttempt.error && `（${status.lastAttempt.error}）`}
            {status.consecutiveFailures > 0 &&
              ` ・ ${status.consecutiveFailures}回連続で失敗中`}
          </>
        ) : (
          "取得試行の記録はまだありません"
        )}
        {lastGap &&
          ` ・ 直近の欠落：${monthDayFmt.format(new Date(lastGap.startAt))} ${fmtTime(lastGap.startAt)}〜${monthDayFmt.format(new Date(lastGap.endAt))} ${fmtTime(lastGap.endAt)}（${lastGap.hours}時間）`}
      </p>
    </section>
  );
}

function HourStrip({ hours }: { hours: DayData["hours"] }) {
  const okCount = hours.filter((h) => h.status === "ok").length;
  const failCount = hours.filter((h) => h.status === "fail").length;
  return (
    <div>
      <div
        className="flex gap-[3px]"
        role="img"
        aria-label={`0時から23時までの取得状況：取得できた時間 ${okCount}、失敗 ${failCount}、記録なし ${hours.length - okCount - failCount - hours.filter((h) => h.status === "future").length}`}
      >
        {hours.map((h) => (
          <span
            key={h.hour}
            title={`${h.hour}時：${
              h.status === "ok"
                ? "取得できた"
                : h.status === "fail"
                  ? "失敗"
                  : h.status === "future"
                    ? "これから"
                    : "記録なし"
            }`}
            className={`flex h-6 flex-1 items-center justify-center rounded-[4px] text-[11px] leading-none ${
              h.status === "ok"
                ? "bg-[var(--accent)] text-white"
                : h.status === "fail"
                  ? "border border-[var(--accent)] font-semibold text-[var(--accent)]"
                  : h.status === "future"
                    ? "border border-dashed border-[var(--border)] opacity-50"
                    : "border border-[var(--border)]"
            }`}
          >
            {h.status === "fail" ? "×" : ""}
          </span>
        ))}
      </div>
      <div className="mt-1 flex justify-between text-[10px] text-[var(--dim)]">
        <span>0時</span>
        <span>6時</span>
        <span>12時</span>
        <span>18時</span>
        <span>23時</span>
      </div>
      <p className="mt-1 text-[11px] text-[var(--dim)]">
        塗り＝取得できた時間、×＝取得を試みて失敗、空白＝記録なし
      </p>
    </div>
  );
}

function QualityDot({
  quality,
  selected,
}: {
  quality: DayQuality;
  selected?: boolean;
}) {
  return (
    <span
      aria-hidden
      title={QUALITY_LABELS[quality]}
      className={`qdot qdot--${quality} mt-0.5 inline-block h-1.5 w-1.5 shrink-0 rounded-full ${
        selected ? "qdot--selected" : ""
      }`}
    />
  );
}

function YearAgoCard({
  date,
  onOpen,
}: {
  date: string;
  onOpen: (date: string) => void;
}) {
  const yearAgo = useQuery({
    queryKey: ["yearAgo", date],
    queryFn: () => api.getYearAgo({ date }),
  });
  const data = yearAgo.data;
  if (!data || !data.hasData) return null;
  const first = data.stays[0];
  return (
    <section aria-label="去年の今日" className="mt-5">
      <button
        type="button"
        onClick={() => onOpen(data.date)}
        className="flex w-full items-center gap-3 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-4 py-3 text-left"
      >
        {data.photo && (
          <img
            src={data.photo.url}
            alt={data.photo.caption ?? "去年の今日の写真"}
            loading="lazy"
            className="h-12 w-12 shrink-0 rounded-lg border border-[var(--border)] object-cover"
          />
        )}
        <span className="min-w-0">
          <span className="block text-xs text-[var(--dim)]">
            去年の今日（{data.date.slice(0, 4)}年
            {Number(data.date.slice(5, 7))}月{Number(data.date.slice(8))}日）
          </span>
          <span className="block truncate text-sm font-medium">
            {first
              ? `${first.name} ${fmtTime(first.startAt)}〜${fmtTime(first.endAt)}`
              : "記録のある日でした"}
            {data.stays.length > 1 && ` ほか${data.stays.length - 1}件の滞在`}
          </span>
        </span>
      </button>
    </section>
  );
}

interface DialCell {
  label: string;
  color: string;
  provisional: boolean;
  empty: boolean;
}

function DayDial({ day, date }: { day: DayData; date: string }) {
  const [mode, setMode] = useState<"place" | "kind">("place");
  const [selectedHour, setSelectedHour] = useState<number | null>(null);

  const { cells, topNames } = useMemo(() => {
    const dayStartMs = Date.parse(`${date}T00:00:00+09:00`);
    const nameMinutes = new Map<string, number>();
    for (const seg of day.segments) {
      if (seg.kind !== "stay" || seg.source === "provisional") continue;
      const name = seg.placeName ?? seg.address ?? "その他";
      nameMinutes.set(
        name,
        (nameMinutes.get(name) ?? 0) +
          (Date.parse(seg.endAt) - Date.parse(seg.startAt)) / 60000,
      );
    }
    const tops = [...nameMinutes.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4)
      .map(([name]) => name);
    const built: DialCell[] = [];
    for (let h = 0; h < 24; h++) {
      const hStart = dayStartMs + h * 3600000;
      const hEnd = hStart + 3600000;
      let best: { seg: DaySegment; overlap: number } | null = null;
      for (const seg of day.segments) {
        const overlap =
          Math.min(Date.parse(seg.endAt), hEnd) -
          Math.max(Date.parse(seg.startAt), hStart);
        if (overlap > 0 && (!best || overlap > best.overlap)) {
          best = { seg, overlap };
        }
      }
      if (!best) {
        built.push({
          label: "記録なし",
          color: "transparent",
          provisional: false,
          empty: true,
        });
        continue;
      }
      const seg = best.seg;
      const provisional = seg.source === "provisional";
      if (mode === "kind") {
        built.push({
          label: seg.kind === "move" ? "移動" : "滞在",
          color: seg.kind === "move" ? MOVE_COLOR : CATEGORY_COLORS[0]!,
          provisional,
          empty: false,
        });
      } else if (seg.kind === "move") {
        built.push({
          label: "移動",
          color: MOVE_COLOR,
          provisional: false,
          empty: false,
        });
      } else {
        const name = seg.placeName ?? seg.address ?? "その他";
        const label = tops.includes(name) ? name : "その他";
        built.push({
          label,
          color: categoryColor(label, tops),
          provisional,
          empty: false,
        });
      }
    }
    return { cells: built, topNames: tops };
  }, [day, date, mode]);

  const hourSegments = useMemo(() => {
    if (selectedHour === null) return [];
    const dayStartMs = Date.parse(`${date}T00:00:00+09:00`);
    const hStart = dayStartMs + selectedHour * 3600000;
    const hEnd = hStart + 3600000;
    return day.segments.filter(
      (seg) =>
        Date.parse(seg.startAt) < hEnd && Date.parse(seg.endAt) > hStart,
    );
  }, [day, date, selectedHour]);

  const hourPointCount = useMemo(() => {
    if (selectedHour === null) return 0;
    const dayStartMs = Date.parse(`${date}T00:00:00+09:00`);
    const hStart = dayStartMs + selectedHour * 3600000;
    const hEnd = hStart + 3600000;
    return day.points.filter((p) => {
      const t = Date.parse(p.capturedAt);
      return t >= hStart && t < hEnd;
    }).length;
  }, [day, date, selectedHour]);

  const legend =
    mode === "place"
      ? [
          ...topNames.map((name) => ({
            name,
            color: categoryColor(name, topNames),
          })),
          { name: "その他", color: OTHER_COLOR },
          { name: "移動", color: MOVE_COLOR },
        ]
      : [
          { name: "滞在", color: CATEGORY_COLORS[0]! },
          { name: "移動", color: MOVE_COLOR },
        ];

  return (
    <div>
      <div className="flex items-center gap-2">
        <div
          className="flex rounded-full border border-[var(--border)] bg-[var(--surface)] p-1"
          role="group"
          aria-label="文字盤の色分け"
        >
          {(
            [
              { key: "place", label: "場所別" },
              { key: "kind", label: "滞在・移動別" },
            ] as const
          ).map((t) => (
            <button
              key={t.key}
              type="button"
              aria-pressed={mode === t.key}
              onClick={() => setMode(t.key)}
              className={`min-h-8 rounded-full px-3 text-xs font-medium ${
                mode === t.key
                  ? "bg-[var(--accent)] text-white"
                  : "text-[var(--dim)]"
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
        <p className="text-xs text-[var(--dim)]">
          区画をタップすると、その時間のメモと写真が出ます
        </p>
      </div>

      <div className="mx-auto mt-3 w-full max-w-[340px]">
        <svg
          viewBox="0 0 220 220"
          className="w-full"
          role="group"
          aria-label="24時間の文字盤"
        >
          {cells.map((cell, h) => {
            const a0 = -90 + h * 15 + 0.9;
            const a1 = -90 + (h + 1) * 15 - 0.9;
            const selected = selectedHour === h;
            return (
              <path
                key={h}
                d={wedgePath(110, 110, 100, 60, a0, a1)}
                fill={cell.color}
                fillOpacity={cell.provisional ? 0.4 : cell.empty ? 0 : 0.92}
                stroke={
                  selected
                    ? "var(--text)"
                    : cell.empty
                      ? "var(--border)"
                      : "var(--surface)"
                }
                strokeWidth={selected ? 2.4 : 1}
                strokeDasharray={cell.provisional ? "4 3" : undefined}
                role="button"
                tabIndex={0}
                aria-label={`${h}時台：${cell.label}${cell.provisional ? "（確定前の記録）" : ""}`}
                aria-pressed={selected}
                className="cursor-pointer"
                onClick={() => setSelectedHour(selected ? null : h)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    setSelectedHour(selected ? null : h);
                  }
                }}
              />
            );
          })}
          {([0, 6, 12, 18] as const).map((h) => {
            const [x, y] = polarPoint(110, 110, 46, -90 + h * 15 + 7.5);
            return (
              <text
                key={h}
                x={x}
                y={y}
                textAnchor="middle"
                dominantBaseline="middle"
                fontSize="13"
                fill="var(--dim)"
              >
                {h}
              </text>
            );
          })}
          <text
            x={110}
            y={104}
            textAnchor="middle"
            fontSize="12"
            fill="var(--dim)"
          >
            {selectedHour === null ? "24時間" : `${selectedHour}時台`}
          </text>
          <text
            x={110}
            y={122}
            textAnchor="middle"
            fontSize="11"
            fill="var(--dim)"
          >
            {selectedHour === null
              ? ""
              : (cells[selectedHour]?.label ?? "")}
          </text>
        </svg>
      </div>

      <ul className="mt-2 flex flex-wrap justify-center gap-x-4 gap-y-1">
        {legend.map((item) => (
          <li
            key={item.name}
            className="flex items-center gap-1.5 text-xs text-[var(--dim)]"
          >
            <span
              aria-hidden
              className="inline-block h-3 w-3 rounded-sm"
              style={{ background: item.color }}
            />
            {item.name}
          </li>
        ))}
        <li className="flex items-center gap-1.5 text-xs text-[var(--dim)]">
          <span
            aria-hidden
            className="inline-block h-3 w-3 rounded-sm border border-dashed border-[var(--dim)]"
          />
          薄い・破線＝確定前の記録
        </li>
      </ul>
      <p className="mt-2 text-center text-[11px] leading-relaxed text-[var(--dim)]">
        色は記録された滞在・移動がその時間を占めた分だけ塗っています。記録のない時間は空白で、点と点の間をつないで道らしく見せることはしていません。
      </p>

      {selectedHour !== null && (
        <div className="mt-4 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-4 py-3">
          <p className="text-sm font-medium">
            {selectedHour}時台
            <span className="ml-2 text-xs font-normal text-[var(--dim)]">
              記録ポイント {hourPointCount} 件
            </span>
          </p>
          {hourSegments.length === 0 ? (
            <p className="mt-1 text-sm text-[var(--dim)]">
              この時間の記録はありません。
            </p>
          ) : (
            <ul className="mt-2 space-y-3">
              {hourSegments.map((seg) => (
                <li key={seg.id}>
                  <p className="text-sm">
                    <span className="font-medium">
                      {seg.kind === "stay"
                        ? (seg.placeName ?? seg.address ?? "滞在")
                        : activityLabel(seg.activityType)}
                    </span>
                    <span className="text-[var(--dim)]">
                      {" "}
                      ・ {fmtTime(seg.startAt)} 〜 {fmtTime(seg.endAt)}
                      {seg.source === "provisional" && " ・ 確定前"}
                    </span>
                  </p>
                  {seg.notes.map((note) => (
                    <p
                      key={note.id}
                      className="mt-1 font-serif text-sm leading-relaxed"
                    >
                      {note.text}
                    </p>
                  ))}
                  {seg.photos.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-2">
                      {seg.photos.map((photo) => (
                        <a
                          key={photo.id}
                          href={photo.url}
                          target="_blank"
                          rel="noreferrer"
                        >
                          <img
                            src={photo.url}
                            alt={photo.caption ?? "この時間の写真"}
                            loading="lazy"
                            className="h-16 w-16 rounded-lg border border-[var(--border)] object-cover"
                          />
                        </a>
                      ))}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

function YearHeatmap({
  year,
  onOpenDay,
}: {
  year: number;
  onOpenDay: (date: string) => void;
}) {
  const heat = useQuery({
    queryKey: ["yearHeatmap", year],
    queryFn: () => api.getYearHeatmap({ year }),
  });
  if (heat.isPending) {
    return (
      <p className="py-10 text-center text-sm text-[var(--dim)]">
        読み込んでいます…
      </p>
    );
  }
  if (heat.error || !heat.data) {
    return (
      <p className="py-10 text-center text-sm text-[var(--dim)]">
        読み込みに失敗しました。
        <button
          type="button"
          onClick={() => void heat.refetch()}
          className="ml-2 underline"
        >
          もう一度試す
        </button>
      </p>
    );
  }
  const data: YearHeatData = heat.data;
  if (data.days.length === 0) {
    return (
      <div className="mt-6 rounded-[var(--radius)] border border-dashed border-[var(--border)] px-5 py-10 text-center">
        <p className="text-sm leading-relaxed text-[var(--dim)]">
          この年の記録はまだありません。
        </p>
      </div>
    );
  }
  const byDate = new Map(data.days.map((d) => [d.date, d]));
  const rows: { date: string; cells: (string | null)[] }[] = [];
  const cursor = new Date(Date.UTC(year, 0, 1));
  while (cursor.getUTCFullYear() === year) {
    const ds = cursor.toISOString().slice(0, 10);
    const found = byDate.get(ds);
    rows.push({
      date: ds,
      cells: found ? found.cells : Array<string | null>(24).fill(null),
    });
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return (
    <div>
      <ul className="flex flex-wrap gap-x-4 gap-y-1">
        {data.categories.map((cat) => (
          <li
            key={cat}
            className="flex items-center gap-1.5 text-xs text-[var(--dim)]"
          >
            <span
              aria-hidden
              className="inline-block h-3 w-3 rounded-sm"
              style={{ background: categoryColor(cat, data.categories) }}
            />
            {cat}
          </li>
        ))}
        <li className="flex items-center gap-1.5 text-xs text-[var(--dim)]">
          <span
            aria-hidden
            className="inline-block h-3 w-3 rounded-sm border border-[var(--border)]"
          />
          データなし
        </li>
      </ul>
      <div
        className="mt-3 grid items-center gap-x-1 text-[10px] text-[var(--dim)]"
        style={{ gridTemplateColumns: "2rem repeat(24, minmax(0, 1fr))" }}
        aria-hidden
      >
        <span />
        {[0, 6, 12, 18, 23].map((h) => (
          <span
            key={h}
            style={{ gridColumn: `${h + 2} / span 1` }}
            className="text-center"
          >
            {h}
          </span>
        ))}
      </div>
      <div role="list" aria-label={`${year}年の日ごとの色の帯`}>
        {rows.map((row) => {
          const month = Number(row.date.slice(5, 7));
          const dayNum = Number(row.date.slice(8));
          const showMonth = dayNum === 1;
          const hasData = row.cells.some((c) => c !== null);
          return (
            <button
              key={row.date}
              type="button"
              role="listitem"
              aria-label={`${month}月${dayNum}日を開く${hasData ? "" : "（記録なし）"}`}
              onClick={() => onOpenDay(row.date)}
              className="grid w-full items-center gap-x-1 py-[1.5px] text-left"
              style={{
                gridTemplateColumns: "2rem repeat(24, minmax(0, 1fr))",
              }}
            >
              <span className="pr-1 text-right text-[10px] leading-none text-[var(--dim)]">
                {showMonth ? `${month}月` : ""}
              </span>
              {row.cells.map((cell, h) => (
                <span
                  key={h}
                  aria-hidden
                  className="block h-[7px] rounded-[2px]"
                  style={{
                    background:
                      cell === null
                        ? "var(--border)"
                        : categoryColor(cell, data.categories),
                    opacity: cell === null ? 0.35 : 0.92,
                  }}
                />
              ))}
            </button>
          );
        })}
      </div>
      <p className="mt-3 text-[11px] leading-relaxed text-[var(--dim)]">
        1行が1日、左から0時〜23時。色はその時間をいちばん長く占めた場所です。行をタップするとその日が開きます。
      </p>
    </div>
  );
}

function PlaceHistoryView({
  placeId,
  onBack,
  onOpenDay,
}: {
  placeId: number;
  onBack: () => void;
  onOpenDay: (date: string) => void;
}) {
  const history = useQuery({
    queryKey: ["placeHistory", placeId],
    queryFn: () => api.getPlaceHistory({ placeId }),
  });
  const data: PlaceHistoryData | undefined = history.data;
  const maxMonthMinutes = data
    ? Math.max(1, ...data.monthly.map((m) => m.minutes))
    : 1;
  const latestGap = data?.visitDays[0]?.gapDays ?? null;
  return (
    <section aria-label="場所の履歴" className="mt-6">
      <button
        type="button"
        onClick={onBack}
        className="min-h-11 rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 text-sm"
      >
        ← 戻る
      </button>
      {history.isPending && (
        <p className="py-10 text-center text-sm text-[var(--dim)]">
          読み込んでいます…
        </p>
      )}
      {history.error && (
        <p className="py-10 text-center text-sm text-[var(--dim)]">
          読み込みに失敗しました。
          <button
            type="button"
            onClick={() => void history.refetch()}
            className="ml-2 underline"
          >
            もう一度試す
          </button>
        </p>
      )}
      {data && (
        <>
          <h2 className="mt-4 font-serif text-3xl leading-tight">
            {data.place.name}
          </h2>
          <p className="mt-2 text-sm leading-relaxed text-[var(--dim)]">
            滞在 {data.totalStays} 回 ・ {data.visitDays.length} 日 ・ 合計{" "}
            {fmtMinutes(data.totalMinutes)}
            {latestGap !== null &&
              ` ・ 直近の再訪は${gapLabel(latestGap)}（前回から ${latestGap} 日）`}
          </p>

          {data.monthly.length > 0 && (
            <div className="mt-6">
              <h3 className="font-serif text-lg">月ごとの滞在時間</h3>
              <div
                className="mt-3 flex h-28 items-end gap-1"
                role="img"
                aria-label={data.monthly
                  .map(
                    (m) =>
                      `${m.month.slice(0, 4)}年${Number(m.month.slice(5))}月 ${fmtMinutes(m.minutes)}`,
                  )
                  .join("、")}
              >
                {data.monthly.map((m) => (
                  <div
                    key={m.month}
                    className="flex min-w-0 flex-1 flex-col items-center gap-1"
                  >
                    <div
                      title={`${m.month}：${fmtMinutes(m.minutes)}`}
                      className="w-full rounded-t-sm bg-[var(--accent)]"
                      style={{
                        height: `${Math.max(4, Math.round((m.minutes / maxMonthMinutes) * 84))}px`,
                        opacity: 0.85,
                      }}
                    />
                    <span className="text-[9px] leading-none text-[var(--dim)]">
                      {Number(m.month.slice(5))}
                    </span>
                  </div>
                ))}
              </div>
              <p className="mt-1 text-right text-[10px] text-[var(--dim)]">
                数字は月
              </p>
            </div>
          )}

          {data.visitDays.length === 0 ? (
            <div className="mt-6 rounded-[var(--radius)] border border-dashed border-[var(--border)] px-5 py-10 text-center">
              <p className="text-sm leading-relaxed text-[var(--dim)]">
                この場所での滞在記録はまだありません。
              </p>
            </div>
          ) : (
            <ol className="mt-6 divide-y divide-[var(--border)] rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]">
              {data.visitDays.map((visit) => (
                <li key={visit.date} className="px-4 py-3">
                  <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                    <button
                      type="button"
                      onClick={() => onOpenDay(visit.date)}
                      className="min-h-8 text-left font-serif text-lg leading-snug underline-offset-4 hover:underline"
                    >
                      {Number(visit.date.slice(5, 7))}月
                      {Number(visit.date.slice(8))}日
                      <span className="ml-2 text-xs font-normal text-[var(--dim)]">
                        {weekdayFmt.format(
                          new Date(`${visit.date}T00:00:00+09:00`),
                        )}
                        曜日
                      </span>
                    </button>
                    {visit.gapDays !== null && (
                      <span className="rounded-full border border-[var(--border)] px-2 py-0.5 text-[11px] text-[var(--dim)]">
                        {gapLabel(visit.gapDays)}（前回から {visit.gapDays} 日）
                      </span>
                    )}
                  </div>
                  <p className="mt-0.5 text-sm text-[var(--dim)]">
                    {fmtTime(visit.firstStartAt)} 〜 {fmtTime(visit.lastEndAt)}{" "}
                    ・ 滞在合計 {fmtMinutes(visit.minutes)}
                    {visit.stayCount > 1 && ` ・ ${visit.stayCount}回に分けて`}
                  </p>
                  {visit.notes.map((note) => (
                    <p
                      key={note.id}
                      className="mt-1.5 font-serif text-sm leading-relaxed"
                    >
                      {note.text}
                    </p>
                  ))}
                  {visit.photos.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-2">
                      {visit.photos.map((photo) => (
                        <a
                          key={photo.id}
                          href={photo.url}
                          target="_blank"
                          rel="noreferrer"
                        >
                          <img
                            src={photo.url}
                            alt={photo.caption ?? `${data.place.name}の写真`}
                            loading="lazy"
                            className="h-16 w-16 rounded-lg border border-[var(--border)] object-cover"
                          />
                        </a>
                      ))}
                    </div>
                  )}
                </li>
              ))}
            </ol>
          )}
        </>
      )}
    </section>
  );
}

interface PlaceForMap {
  label: string;
  address?: string;
  lat: number;
  lng: number;
}

function DayMap({
  places,
  getRows,
  mapKey,
}: {
  places: PlaceForMap[];
  getRows: () => (HTMLElement | null)[];
  mapKey: string;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [unavailable, setUnavailable] = useState(false);

  useEffect(() => {
    setUnavailable(false);
    const el = containerRef.current;
    if (!el || places.length === 0) return;
    const rows = getRows().filter(
      (r): r is HTMLElement => r !== null,
    );
    if (rows.length !== places.length) return;
    const handle = mountPlaceListMap(
      el,
      { places, rows },
      () => setUnavailable(true),
    );
    if (handle === null) setUnavailable(true);
    // The map control owns its DOM node; React replaces the node via key
    // when the day or its stays change, so there is nothing to tear down.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mapKey]);

  if (places.length === 0 || unavailable) return null;
  return (
    <div
      key={mapKey}
      ref={containerRef}
      role="img"
      aria-label="その日の滞在場所の地図"
      className="h-[260px] w-full overflow-hidden rounded-[var(--radius)] border border-[var(--border)]"
    />
  );
}

type DayPhoto = DaySegment["photos"][number];

function PhotoThumb({
  photo,
  alt,
  onDelete,
  disabled,
}: {
  photo: DayPhoto;
  alt: string;
  onDelete: () => void;
  disabled: boolean;
}) {
  return (
    <div className="relative">
      <a href={photo.url} target="_blank" rel="noreferrer">
        <img
          src={photo.url}
          alt={photo.caption ?? alt}
          loading="lazy"
          className="h-24 w-24 rounded-lg border border-[var(--border)] object-cover"
        />
      </a>
      <button
        type="button"
        aria-label="この写真を削除"
        disabled={disabled}
        onClick={onDelete}
        className="absolute right-1 top-1 flex h-7 w-7 items-center justify-center rounded-full bg-black/60 text-sm leading-none text-white disabled:opacity-50"
      >
        ×
      </button>
    </div>
  );
}

function ImportPanel() {
  const queryClient = useQueryClient();
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [parsed, setParsed] = useState<ParseResult | null>(null);
  const [fileName, setFileName] = useState("");
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const range = useMemo(() => {
    if (!parsed) return null;
    const times = [
      ...parsed.segments.map((s) => s.startAt),
      ...parsed.points.map((p) => p.capturedAt),
    ];
    if (times.length === 0) return null;
    return {
      first: jstDateOf(Math.min(...times)),
      last: jstDateOf(Math.max(...times)),
    };
  }, [parsed]);

  const onFile = async (file: File) => {
    setBusy(true);
    setStatus("ファイルを読み込んでいます…");
    setParsed(null);
    try {
      const text = await file.text();
      const result = parseTimelineExport(text);
      if (result.segments.length === 0 && result.points.length === 0) {
        setStatus("このファイルからは読み取れる記録がありませんでした。");
        return;
      }
      setFileName(file.name);
      setParsed(result);
      setStatus(null);
    } catch (error) {
      setStatus(
        error instanceof Error
          ? error.message
          : "ファイルの読み込みに失敗しました。",
      );
    } finally {
      setBusy(false);
    }
  };

  const runInboxImport = async () => {
    setBusy(true);
    setStatus(
      "置いてある書き出しファイルを取り込んでいます…（数分かかることがあります）",
    );
    try {
      const res = await api.importInboxTimeline({});
      setStatus(
        res.alreadyImported
          ? `このファイルは取り込み済みです：滞在・移動 ${res.segmentCount} 件、位置ポイント ${res.pointCount} 件（${res.firstDate} 〜 ${res.lastDate}）。`
          : `取り込みました：滞在・移動 ${res.segmentsAdded} 件、位置ポイント ${res.pointsAdded} 件（${res.firstDate} 〜 ${res.lastDate}）。`,
      );
      void queryClient.invalidateQueries();
    } catch {
      setStatus(
        "取り込みに失敗しました。途中まで取り込まれた分は残っています。もう一度実行すると続きから進みます。",
      );
    } finally {
      setBusy(false);
    }
  };

  const runImport = async () => {
    if (!parsed || !range) return;
    setBusy(true);
    let addedSegments = 0;
    let addedPoints = 0;
    try {
      for (let i = 0; i < parsed.segments.length; i += 500) {
        const batch = parsed.segments.slice(i, i + 500);
        setStatus(
          `取り込み中… 滞在・移動 ${Math.min(i + 500, parsed.segments.length)} / ${parsed.segments.length} 件`,
        );
        const res = await api.importSegments({
          fileName,
          format: parsed.format,
          segments: batch.map((s) => ({
            kind: s.kind,
            startAt: s.startAt,
            endAt: s.endAt,
            lat: s.lat,
            lng: s.lng,
            endLat: s.endLat ?? null,
            endLng: s.endLng ?? null,
            placeName: s.placeName ?? null,
            address: s.address ?? null,
            distanceM: s.distanceM ?? null,
            activityType: s.activityType ?? null,
            semanticType: s.semanticType ?? null,
          })),
        });
        addedSegments += res.added;
      }
      for (let i = 0; i < parsed.points.length; i += 2000) {
        const batch = parsed.points.slice(i, i + 2000);
        setStatus(
          `取り込み中… 位置ポイント ${Math.min(i + 2000, parsed.points.length)} / ${parsed.points.length} 件`,
        );
        const res = await api.importPoints({
          points: batch.map((p) => ({
            capturedAt: p.capturedAt,
            lat: p.lat,
            lng: p.lng,
            accuracyM: p.accuracyM ?? null,
          })),
        });
        addedPoints += res.added;
      }
      for (const place of parsed.frequentPlaces) {
        const upper = place.semanticType.toUpperCase();
        const name =
          upper === "HOME" ? "自宅" : upper === "WORK" ? "職場" : null;
        if (name) {
          await api.registerNamedPlace({ name, lat: place.lat, lng: place.lng });
        }
      }
      await api.finishImport({
        fileName,
        format: parsed.format,
        segmentCount: addedSegments,
        pointCount: addedPoints,
        firstDate: range.first,
        lastDate: range.last,
      });
      setStatus(
        `取り込みました：滞在・移動 ${addedSegments} 件、位置ポイント ${addedPoints} 件（${range.first} 〜 ${range.last}）。重複した分は自動で省かれています。`,
      );
      setParsed(null);
      void queryClient.invalidateQueries();
    } catch {
      setStatus(
        "取り込みの途中で失敗しました。途中まで取り込まれた分は残っています。もう一度実行すると、残りだけが追加されます。",
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-label="過去のタイムラインを取り込む" className="mt-10">
      <h2 className="font-serif text-lg text-[var(--text)]">
        過去の取り込み
      </h2>
      <p className="mt-2 text-sm leading-relaxed text-[var(--dim)]">
        Googleマップのタイムラインはスマホの中に保存されているため、書き出したJSONファイルから取り込みます。iPhoneの場合は
        Googleマップ アプリ → プロフィール写真 → タイムライン →「…」→
        タイムラインをエクスポート、で作れます。旧Google
        Takeoutのファイル（セマンティック履歴 / Records.json）にも対応しています。
      </p>
      <input
        ref={fileRef}
        type="file"
        accept=".json,application/json"
        aria-label="タイムラインのJSONファイルを選ぶ"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) void onFile(file);
          e.target.value = "";
        }}
      />
      <div className="mt-3 flex flex-wrap gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={() => fileRef.current?.click()}
          className="min-h-11 rounded-full bg-[var(--accent)] px-5 text-sm font-medium text-white disabled:opacity-50"
        >
          書き出しファイルを選ぶ
        </button>
        {parsed && range && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void runImport()}
            className="min-h-11 rounded-full border border-[var(--accent)] px-5 text-sm font-medium text-[var(--accent)] disabled:opacity-50"
          >
            この内容を取り込む
          </button>
        )}
        <button
          type="button"
          disabled={busy}
          onClick={() => void runInboxImport()}
          className="min-h-11 rounded-full border border-[var(--border)] bg-[var(--surface)] px-5 text-sm disabled:opacity-50"
        >
          置いてある書き出しファイルを取り込む
        </button>
      </div>
      <p className="mt-2 text-xs leading-relaxed text-[var(--dim)]">
        Museに渡してある書き出しファイル（2024年12月〜2026年11月分）は、上のボタンからも取り込めます。取り込み済みの場合はその旨が表示され、二重には入りません。
      </p>
      {parsed && range && (
        <p className="mt-3 text-sm text-[var(--text)]">
          {fileName}：{parsed.format}／滞在・移動 {parsed.segments.length}{" "}
          件、位置ポイント {parsed.points.length} 件／期間 {range.first} 〜{" "}
          {range.last}
        </p>
      )}
      {status && (
        <p role="status" className="mt-3 text-sm leading-relaxed text-[var(--dim)]">
          {status}
        </p>
      )}
    </section>
  );
}

export function App() {
  const queryClient = useQueryClient();
  const today = jstDateOf(Date.now());
  const [date, setDate] = useState(today);
  const [renaming, setRenaming] = useState<DaySegment | null>(null);
  const [renameText, setRenameText] = useState("");
  const [registerPlace, setRegisterPlace] = useState(true);
  const [captureNote, setCaptureNote] = useState<string | null>(null);
  const photoInputRef = useRef<HTMLInputElement | null>(null);
  const [photoTarget, setPhotoTarget] = useState<DaySegment | null>(null);
  const [photoNote, setPhotoNote] = useState<string | null>(null);
  const [photoBusy, setPhotoBusy] = useState(false);
  const [dayNoteText, setDayNoteText] = useState("");
  const [dayNoteError, setDayNoteError] = useState<string | null>(null);
  const [renameError, setRenameError] = useState<string | null>(null);
  const [stayNoteError, setStayNoteError] = useState<string | null>(null);
  const [noteTarget, setNoteTarget] = useState<DaySegment | null>(null);
  const [stayNoteText, setStayNoteText] = useState("");
  const [view, setView] = useState<"day" | "month" | "album" | "year">("day");
  const [albumMonth, setAlbumMonth] = useState<string | null>(null);
  const [placeId, setPlaceId] = useState<number | null>(null);
  const [dayDisplay, setDayDisplay] = useState<"list" | "dial">("list");
  const [mapMode, setMapMode] = useState<"map" | "pillars">("map");
  const [pillarsFailed, setPillarsFailed] = useState(false);
  const [yearView, setYearView] = useState(() => Number(today.slice(0, 4)));
  const rowRefs = useRef<(HTMLElement | null)[]>([]);

  const day = useQuery({
    queryKey: ["day", date],
    queryFn: () => api.getDay({ date }),
  });
  const status = useQuery({
    queryKey: ["status"],
    queryFn: () => api.getStatus({}),
    refetchInterval: 60_000,
  });
  const daysIndex = useQuery({
    queryKey: ["days"],
    queryFn: () => api.listDays({}),
  });
  const imports = useQuery({
    queryKey: ["imports"],
    queryFn: () => api.getImports({}),
  });
  const namedPlaces = useQuery({
    queryKey: ["namedPlaces"],
    queryFn: () => api.getNamedPlaces({}),
  });
  const currentMonth = date.slice(0, 7);
  const monthSummary = useQuery({
    queryKey: ["monthSummary", currentMonth],
    queryFn: () => api.getMonthSummary({ month: currentMonth }),
    enabled: view === "month",
  });
  const album = useQuery({
    queryKey: ["album"],
    queryFn: () => api.getAlbum({}),
    enabled: view === "album",
  });

  const capture = useMutation({
    mutationFn: async () => await api.captureNow({}),
    onSuccess: (res) => {
      setCaptureNote(
        res.started
          ? "現在地の取り込みを依頼しました。数十秒〜数分で、このページに反映されます。"
          : "取り込みを開始できませんでした。少し待ってからもう一度試してください。",
      );
    },
    onError: () =>
      setCaptureNote("取り込みを開始できませんでした。通信状態を確認してください。"),
  });

  const recordBrowser = useMutation({
    mutationFn: async (args: {
      lat: number;
      lng: number;
      accuracyM: number | null;
    }) => await api.recordPoint(args),
    onSuccess: (res) => {
      setCaptureNote("この端末の現在地を記録しました。");
      setDate(res.date);
      void queryClient.invalidateQueries();
    },
    onError: () => setCaptureNote("位置を記録できませんでした。"),
  });

  const rename = useMutation({
    mutationFn: async () => {
      if (!renaming) throw new Error("no segment");
      return await api.renameStay({
        segmentId: renaming.id,
        name: renameText.trim(),
        registerAsPlace: registerPlace,
      });
    },
    onSuccess: () => {
      setRenaming(null);
      setRenameText("");
      void queryClient.invalidateQueries();
    },
  });

  const deletePlace = useMutation({
    mutationFn: async (id: number) => await api.deleteNamedPlace({ id }),
    onSuccess: () => void queryClient.invalidateQueries(),
  });
  const deleteImport = useMutation({
    mutationFn: async (id: number) => await api.deleteImport({ id }),
    onSuccess: () => void queryClient.invalidateQueries(),
  });

  const deletePhoto = useMutation({
    mutationFn: async (id: number) => await api.deletePhoto({ id }),
    onSuccess: () => void queryClient.invalidateQueries(),
  });

  const addDayNote = useMutation({
    mutationFn: async () =>
      await api.addNote({ date, text: dayNoteText.trim() }),
    onSuccess: () => {
      setDayNoteText("");
      void queryClient.invalidateQueries();
    },
  });

  const addStayNote = useMutation({
    mutationFn: async () => {
      if (!noteTarget) throw new Error("no segment");
      return await api.addNote({
        date,
        text: stayNoteText.trim(),
        segmentId: noteTarget.id,
        lat: noteTarget.lat,
        lng: noteTarget.lng,
      });
    },
    onSuccess: () => {
      setNoteTarget(null);
      setStayNoteText("");
      void queryClient.invalidateQueries();
    },
  });

  const deleteNote = useMutation({
    mutationFn: async (id: number) => await api.deleteNote({ id }),
    onSuccess: () => void queryClient.invalidateQueries(),
  });

  const onPhotoFiles = async (files: FileList) => {
    const target = photoTarget;
    if (!target) return;
    setPhotoBusy(true);
    setPhotoNote("写真を送信しています…");
    let added = 0;
    try {
      for (const file of Array.from(files)) {
        const payload = await fileToPhotoPayload(file);
        await api.addPhoto({
          date,
          segmentId: target.id,
          lat: target.lat,
          lng: target.lng,
          dataBase64: payload.dataBase64,
          mimeType: payload.mimeType,
        });
        added += 1;
      }
      setPhotoNote(
        added > 0 ? `写真を ${added} 枚追加しました。` : null,
      );
      void queryClient.invalidateQueries();
    } catch {
      setPhotoNote(
        added > 0
          ? `${added} 枚は追加しましたが、途中で失敗しました。`
          : "写真を追加できませんでした。この形式の画像は読み込めないことがあります。",
      );
    } finally {
      setPhotoBusy(false);
      setPhotoTarget(null);
    }
  };

  const onBrowserLocate = () => {
    if (!("geolocation" in navigator)) {
      setCaptureNote("この端末ではブラウザの位置取得が使えません。");
      return;
    }
    setCaptureNote("この端末の位置を取得しています…");
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        recordBrowser.mutate({
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
          accuracyM: pos.coords.accuracy,
        });
      },
      () => setCaptureNote("この端末の位置を取得できませんでした。"),
      { enableHighAccuracy: true, timeout: 15000 },
    );
  };

  const segments = day.data?.segments ?? [];
  const stays = segments.filter((s) => s.kind === "stay");
  const mapPlaces: PlaceForMap[] = stays.map((s) => ({
    label: s.placeName ?? s.address ?? "滞在",
    ...(s.address ? { address: s.address } : {}),
    lat: s.lat,
    lng: s.lng,
  }));
  const mapKey = `${date}:${stays.map((s) => s.id).join(",")}`;
  rowRefs.current = [];

  const monthDays = useMemo(() => {
    const byDate = new Map(
      (daysIndex.data?.days ?? []).map((d) => [d.date, d]),
    );
    const [y = 2026, m = 11] = date.split("-").map(Number);
    const firstDow = new Date(Date.UTC(y, m - 1, 1)).getUTCDay();
    const startOffset = (firstDow + 6) % 7; // Monday start
    const cells: { date: string; inMonth: boolean }[] = [];
    const cursor = new Date(Date.UTC(y, m - 1, 1 - startOffset));
    for (let i = 0; i < 42; i++) {
      cells.push({
        date: cursor.toISOString().slice(0, 10),
        inMonth: cursor.getUTCMonth() === m - 1,
      });
      cursor.setUTCDate(cursor.getUTCDate() + 1);
    }
    return { cells, byDate };
  }, [date, daysIndex.data]);

  const selectedDateObj = new Date(`${date}T00:00:00+09:00`);
  const isToday = date === today;

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      <main className="mx-auto w-full max-w-3xl px-4 pb-16">
        {/* Capture health band */}
        {status.data && (
          <div className="pt-4">
            <StatusBand status={status.data} />
          </div>
        )}

        {/* Date header */}
        <header className="pt-6">
          <p className="text-sm text-[var(--dim)]">
            {isToday ? "今日" : weekdayFmt.format(selectedDateObj)}
          </p>
          <h1 className="mt-1 font-serif text-4xl leading-tight">
            {monthDayFmt.format(selectedDateObj)}
            <span className="ml-2 align-middle text-lg text-[var(--dim)]">
              {weekdayFmt.format(selectedDateObj)}曜日
            </span>
          </h1>
          {day.data && (
            <p className="mt-2 text-sm text-[var(--dim)]">
              滞在 {day.data.summary.stayCount} 件 ・ 移動{" "}
              {day.data.summary.moveCount} 件 ・ 合計{" "}
              {fmtDistance(day.data.summary.totalDistanceM)} ・ 記録ポイント{" "}
              {day.data.summary.pointCount} 件
              {day.data.summary.provisionalCount > 0 &&
                ` ・ 確定前の記録 ${day.data.summary.provisionalCount} 件`}
            </p>
          )}
          <div className="mt-4 flex flex-wrap items-center gap-2">
            <button
              type="button"
              aria-label="前の日"
              onClick={() => setDate(shiftDate(date, -1))}
              className="min-h-11 rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 text-sm"
            >
              ← 前の日
            </button>
            <button
              type="button"
              aria-label="次の日"
              onClick={() => setDate(shiftDate(date, 1))}
              className="min-h-11 rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 text-sm"
            >
              次の日 →
            </button>
            {!isToday && (
              <button
                type="button"
                onClick={() => setDate(today)}
                className="min-h-11 rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 text-sm"
              >
                今日に戻る
              </button>
            )}
            <label className="flex min-h-11 items-center gap-2 rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 text-sm">
              日付を選ぶ
              <input
                type="date"
                aria-label="日付を選ぶ"
                value={date}
                onChange={(e) => {
                  if (e.target.value) setDate(e.target.value);
                }}
                className="bg-transparent"
              />
            </label>
          </div>

          {/* Month strip */}
          <div
            aria-label="月のカレンダー"
            className="mt-4 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-3"
          >
            <div className="grid grid-cols-7 gap-1 text-center text-xs text-[var(--dim)]">
              {["月", "火", "水", "木", "金", "土", "日"].map((w) => (
                <span key={w} className="py-1">
                  {w}
                </span>
              ))}
              {monthDays.cells.map((cell) => {
                const info = monthDays.byDate.get(cell.date);
                const selected = cell.date === date;
                return (
                  <button
                    key={cell.date}
                    type="button"
                    aria-label={`${cell.date}${info ? `（滞在${info.stayCount}件、${QUALITY_LABELS[info.quality]}）` : ""}`}
                    aria-current={selected ? "date" : undefined}
                    onClick={() => setDate(cell.date)}
                    className={`flex min-h-10 flex-col items-center justify-center rounded-lg text-sm ${
                      selected
                        ? "bg-[var(--accent)] font-semibold text-white"
                        : cell.inMonth
                          ? "text-[var(--text)]"
                          : "text-[var(--dim)] opacity-50"
                    }`}
                  >
                    {Number(cell.date.slice(8))}
                    {info ? (
                      <QualityDot quality={info.quality} selected={selected} />
                    ) : (
                      <span aria-hidden className="mt-0.5 h-1.5 w-1.5 rounded-full bg-transparent" />
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Capture */}
          <div className="mt-4 flex flex-wrap gap-2">
            <button
              type="button"
              disabled={capture.isPending}
              onClick={() => capture.mutate()}
              className="min-h-11 rounded-full bg-[var(--accent)] px-5 text-sm font-medium text-white disabled:opacity-50"
            >
              現在地を取り込む
            </button>
            <button
              type="button"
              disabled={recordBrowser.isPending}
              onClick={onBrowserLocate}
              className="min-h-11 rounded-full border border-[var(--border)] bg-[var(--surface)] px-5 text-sm disabled:opacity-50"
            >
              この端末の現在地を記録
            </button>
          </div>
          {captureNote && (
            <p role="status" className="mt-2 text-sm text-[var(--dim)]">
              {captureNote}
            </p>
          )}
          <p className="mt-2 text-xs leading-relaxed text-[var(--dim)]">
            位置は1時間ごとに自動でも取り込まれます。精度は滞在と移動の流れが分かる程度で、秒単位の軌跡ではありません。
          </p>
        </header>

        {/* View tabs */}
        <nav aria-label="表示切り替え" className="mt-6">
          <div className="flex rounded-full border border-[var(--border)] bg-[var(--surface)] p-1">
            {(
              [
                { key: "day", label: "日" },
                { key: "month", label: "月のまとめ" },
                { key: "year", label: "年の帯" },
                { key: "album", label: "アルバム" },
              ] as const
            ).map((t) => (
              <button
                key={t.key}
                type="button"
                aria-pressed={view === t.key && placeId === null}
                onClick={() => {
                  setView(t.key);
                  setPlaceId(null);
                }}
                className={`min-h-10 flex-1 rounded-full text-sm font-medium transition-colors ${
                  view === t.key && placeId === null
                    ? "bg-[var(--accent)] text-white"
                    : "text-[var(--dim)]"
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>
        </nav>

        {placeId !== null && (
          <PlaceHistoryView
            placeId={placeId}
            onBack={() => setPlaceId(null)}
            onOpenDay={(d) => {
              setDate(d);
              setPlaceId(null);
              setView("day");
            }}
          />
        )}

        {view === "month" && placeId === null && (
          <section aria-label="月のまとめ" className="mt-6">
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                aria-label="前の月"
                onClick={() => setDate(shiftMonth(date, -1))}
                className="min-h-11 rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 text-sm"
              >
                ← 前の月
              </button>
              <h2 className="font-serif text-2xl">
                {monthLabel(currentMonth)}
              </h2>
              <button
                type="button"
                aria-label="次の月"
                onClick={() => setDate(shiftMonth(date, 1))}
                className="min-h-11 rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 text-sm"
              >
                次の月 →
              </button>
            </div>

            {monthSummary.isPending && (
              <p className="py-10 text-center text-sm text-[var(--dim)]">
                読み込んでいます…
              </p>
            )}
            {monthSummary.error && (
              <p className="py-10 text-center text-sm text-[var(--dim)]">
                読み込みに失敗しました。
                <button
                  type="button"
                  onClick={() => void monthSummary.refetch()}
                  className="ml-2 underline"
                >
                  もう一度試す
                </button>
              </p>
            )}
            {monthSummary.data && (
              <>
                {monthSummary.data.activeDays === 0 &&
                monthSummary.data.stayCount === 0 ? (
                  <div className="mt-6 rounded-[var(--radius)] border border-dashed border-[var(--border)] px-5 py-10 text-center">
                    <p className="text-sm leading-relaxed text-[var(--dim)]">
                      この月の記録はまだありません。日表示で記録が貯まると、ここにまとめが出ます。
                    </p>
                  </div>
                ) : (
                  <>
                    <div className="mt-5 grid grid-cols-2 gap-3 sm:grid-cols-3">
                      {[
                        {
                          label: "総移動距離",
                          value: fmtDistance(monthSummary.data.totalDistanceM),
                        },
                        {
                          label: "記録があった日",
                          value: `${monthSummary.data.activeDays}日`,
                        },
                        {
                          label: "滞在",
                          value: `${monthSummary.data.stayCount}件`,
                        },
                        {
                          label: "移動",
                          value: `${monthSummary.data.moveCount}件`,
                        },
                        {
                          label: "写真",
                          value: `${monthSummary.data.photoCount}枚`,
                        },
                        {
                          label: "一言",
                          value: `${monthSummary.data.noteCount}件`,
                        },
                      ].map((stat) => (
                        <div
                          key={stat.label}
                          className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-4 py-3"
                        >
                          <p className="text-xs text-[var(--dim)]">
                            {stat.label}
                          </p>
                          <p className="mt-1 font-serif text-2xl leading-none">
                            {stat.value}
                          </p>
                        </div>
                      ))}
                    </div>

                    {monthSummary.data.topPlaces.length > 0 && (
                      <div className="mt-8">
                        <h3 className="font-serif text-lg">よく行った場所</h3>
                        <ol className="mt-3 divide-y divide-[var(--border)] rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]">
                          {monthSummary.data.topPlaces.map((p, i) => (
                            <li
                              key={`${p.name}-${i}`}
                              className="flex items-center justify-between gap-3 px-4 py-3"
                            >
                              <div className="flex min-w-0 items-center gap-3">
                                <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[var(--accent)] text-[11px] font-semibold text-white">
                                  {i + 1}
                                </span>
                                <div className="min-w-0">
                                  <p className="truncate text-base font-medium">
                                    {p.name}
                                  </p>
                                  <p className="text-xs text-[var(--dim)]">
                                    滞在合計 {fmtMinutes(p.totalMinutes)}
                                  </p>
                                </div>
                              </div>
                              <span className="shrink-0 text-sm text-[var(--dim)]">
                                {p.visitCount}回
                              </span>
                            </li>
                          ))}
                        </ol>
                      </div>
                    )}

                    {monthSummary.data.firstTimePlaces.length > 0 && (
                      <div className="mt-8">
                        <h3 className="font-serif text-lg">
                          この月、初めて行った場所
                        </h3>
                        <ul className="mt-3 flex flex-wrap gap-2">
                          {monthSummary.data.firstTimePlaces.map((p, i) => (
                            <li
                              key={`${p.name}-${i}`}
                              className="rounded-full border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm"
                            >
                              <span className="font-medium">{p.name}</span>
                              <span className="ml-2 text-xs text-[var(--dim)]">
                                {p.firstDate.slice(5).replace("-", "/")}
                              </span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {monthSummary.data.activities.length > 0 && (
                      <div className="mt-8">
                        <h3 className="font-serif text-lg">移動の内訳</h3>
                        <ul className="mt-3 divide-y divide-[var(--border)] rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]">
                          {monthSummary.data.activities.map((a, i) => (
                            <li
                              key={`${a.type ?? "unknown"}-${i}`}
                              className="flex items-center justify-between px-4 py-3 text-sm"
                            >
                              <span className="font-medium">
                                {activityLabel(a.type)}
                              </span>
                              <span className="text-[var(--dim)]">
                                {a.count}件 ・ {fmtDistance(a.distanceM)}
                              </span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {monthSummary.data.daily.length > 0 && (
                      <div className="mt-8">
                        <h3 className="font-serif text-lg">日ごとの記録</h3>
                        <ul className="mt-3 divide-y divide-[var(--border)] rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]">
                          {[...monthSummary.data.daily]
                            .reverse()
                            .map((d) => (
                              <li key={d.date}>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setDate(d.date);
                                    setView("day");
                                  }}
                                  className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left text-sm"
                                >
                                  <span className="flex min-w-0 items-start gap-2">
                                    <QualityDot quality={d.quality} />
                                    <span className="min-w-0">
                                      <span className="block font-medium">
                                        {d.date.slice(5).replace("-", "/")}
                                        <span className="ml-2 text-xs font-normal text-[var(--dim)]">
                                          {weekdayFmt.format(
                                            new Date(
                                              `${d.date}T00:00:00+09:00`,
                                            ),
                                          )}
                                        </span>
                                      </span>
                                      {d.headline && (
                                        <span className="block truncate font-serif text-sm font-normal leading-snug">
                                          {d.headline}
                                        </span>
                                      )}
                                    </span>
                                  </span>
                                  <span className="shrink-0 text-[var(--dim)]">
                                    滞在{d.stayCount} ・ 移動{d.moveCount}
                                    {d.distanceM > 0 &&
                                      ` ・ ${fmtDistance(d.distanceM)}`}
                                    {` ・ ${d.pointCount}点`}
                                  </span>
                                </button>
                              </li>
                            ))}
                        </ul>
                      </div>
                    )}
                  </>
                )}
              </>
            )}
          </section>
        )}

        {view === "album" && placeId === null && (
          <section aria-label="写真アルバム" className="mt-6">
            <div className="flex items-baseline justify-between gap-3">
              <h2 className="font-serif text-2xl">アルバム</h2>
              {album.data && (
                <p className="text-sm text-[var(--dim)]">
                  全{album.data.total}枚
                </p>
              )}
            </div>
            {album.isPending && (
              <p className="py-10 text-center text-sm text-[var(--dim)]">
                読み込んでいます…
              </p>
            )}
            {album.error && (
              <p className="py-10 text-center text-sm text-[var(--dim)]">
                読み込みに失敗しました。
                <button
                  type="button"
                  onClick={() => void album.refetch()}
                  className="ml-2 underline"
                >
                  もう一度試す
                </button>
              </p>
            )}
            {album.data && album.data.total === 0 && (
              <div className="mt-6 rounded-[var(--radius)] border border-dashed border-[var(--border)] px-5 py-10 text-center">
                <p className="text-sm leading-relaxed text-[var(--dim)]">
                  まだ写真がありません。日のタイムラインで滞在に「写真を追加」すると、ここに並びます。
                </p>
                <button
                  type="button"
                  onClick={() => setView("day")}
                  className="mt-4 min-h-11 rounded-full border border-[var(--accent)] px-5 text-sm font-medium text-[var(--accent)]"
                >
                  日の表示に戻る
                </button>
              </div>
            )}
            {album.data && album.data.total > 0 && (
              <>
                {(() => {
                  const months = [
                    ...new Set(album.data.photos.map((p) => p.date.slice(0, 7))),
                  ].sort().reverse();
                  return (
                    <div className="mt-4 flex flex-wrap gap-2">
                      <button
                        type="button"
                        aria-pressed={albumMonth === null}
                        onClick={() => setAlbumMonth(null)}
                        className={`min-h-9 rounded-full px-3 text-xs ${
                          albumMonth === null
                            ? "bg-[var(--accent)] text-white"
                            : "border border-[var(--border)] bg-[var(--surface)] text-[var(--dim)]"
                        }`}
                      >
                        すべて
                      </button>
                      {months.map((m) => (
                        <button
                          key={m}
                          type="button"
                          aria-pressed={albumMonth === m}
                          onClick={() => setAlbumMonth(m)}
                          className={`min-h-9 rounded-full px-3 text-xs ${
                            albumMonth === m
                              ? "bg-[var(--accent)] text-white"
                              : "border border-[var(--border)] bg-[var(--surface)] text-[var(--dim)]"
                          }`}
                        >
                          {monthLabel(m)}
                        </button>
                      ))}
                    </div>
                  );
                })()}
                {(() => {
                  const filtered = album.data.photos.filter(
                    (p) => !albumMonth || p.date.startsWith(albumMonth),
                  );
                  const byMonth = new Map<string, typeof filtered>();
                  for (const p of filtered) {
                    const key = p.date.slice(0, 7);
                    const arr = byMonth.get(key) ?? [];
                    arr.push(p);
                    byMonth.set(key, arr);
                  }
                  const sortedMonths = [...byMonth.keys()].sort().reverse();
                  if (filtered.length === 0) {
                    return (
                      <p className="py-10 text-center text-sm text-[var(--dim)]">
                        この月の写真はありません。
                      </p>
                    );
                  }
                  return sortedMonths.map((m) => (
                    <div key={m} className="mt-7">
                      <h3 className="font-serif text-lg">{monthLabel(m)}</h3>
                      <div className="mt-3 grid grid-cols-3 gap-2 sm:grid-cols-4">
                        {(byMonth.get(m) ?? []).map((photo) => (
                          <figure key={photo.id} className="relative">
                            <a
                              href={photo.url}
                              target="_blank"
                              rel="noreferrer"
                              aria-label={`${photo.date} ${photo.placeName ?? photo.address ?? "滞在場所"}の写真を大きく見る`}
                            >
                              <img
                                src={photo.url}
                                alt={photo.caption ?? photo.placeName ?? "滞在場所の写真"}
                                loading="lazy"
                                className="aspect-square w-full rounded-lg border border-[var(--border)] object-cover"
                              />
                            </a>
                            <button
                              type="button"
                              aria-label="この写真を削除"
                              disabled={deletePhoto.isPending}
                              onClick={() => deletePhoto.mutate(photo.id)}
                              className="absolute right-1 top-1 flex h-7 w-7 items-center justify-center rounded-full bg-black/60 text-sm leading-none text-white disabled:opacity-50"
                            >
                              ×
                            </button>
                            <figcaption className="mt-1.5 px-0.5">
                              <p className="truncate text-[11px] leading-tight text-[var(--text)]">
                                {photo.placeName ?? photo.address ?? "場所の記録"}
                              </p>
                              <p className="text-[11px] leading-tight text-[var(--dim)]">
                                {photo.date.slice(5).replace("-", "/")}
                                {photo.caption ? ` ・ ${photo.caption}` : ""}
                              </p>
                            </figcaption>
                          </figure>
                        ))}
                      </div>
                    </div>
                  ));
                })()}
              </>
            )}
          </section>
        )}

        {view === "year" && placeId === null && (
          <section aria-label="年の帯" className="mt-6">
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                aria-label="前の年"
                onClick={() => setYearView((y) => y - 1)}
                className="min-h-11 rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 text-sm"
              >
                ← 前の年
              </button>
              <h2 className="font-serif text-2xl">{yearView}年</h2>
              <button
                type="button"
                aria-label="次の年"
                onClick={() => setYearView((y) => y + 1)}
                className="min-h-11 rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 text-sm"
              >
                次の年 →
              </button>
            </div>
            <div className="mt-5">
              <YearHeatmap
                year={yearView}
                onOpenDay={(d) => {
                  setDate(d);
                  setView("day");
                }}
              />
            </div>
          </section>
        )}

        {view === "day" && placeId === null && (
          <>
        {/* Hourly capture strip */}
        {day.data && (
          <section aria-label="時間ごとの取得状況" className="mt-5">
            <HourStrip hours={day.data.hours} />
          </section>
        )}

        <YearAgoCard date={date} onOpen={(d) => setDate(d)} />

        {/* Day notes (一言) */}
        <section aria-label="その日の一言" className="mt-5">
          {day.data && day.data.dayNotes.length > 0 && (
            <ul className="space-y-2">
              {day.data.dayNotes.map((note) => (
                <li
                  key={note.id}
                  className="flex items-start justify-between gap-3 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-4 py-3"
                >
                  <p className="font-serif text-base leading-relaxed">
                    {note.text}
                  </p>
                  <button
                    type="button"
                    aria-label="この一言を削除"
                    disabled={deleteNote.isPending}
                    onClick={() => deleteNote.mutate(note.id)}
                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-sm leading-none text-[var(--dim)] disabled:opacity-50"
                  >
                    ×
                  </button>
                </li>
              ))}
            </ul>
          )}
          <form
            className="mt-2 flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (!dayNoteText.trim()) {
                setDayNoteError("一言を入力してください。");
                return;
              }
              setDayNoteError(null);
              addDayNote.mutate();
            }}
          >
            <label htmlFor="day-note" className="sr-only">
              その日の一言を追加
            </label>
            <input
              id="day-note"
              {...FIELDS.addNote.text}
              value={dayNoteText}
              onChange={(e) => setDayNoteText(e.target.value)}
              placeholder="この日の一言（例：市長選を見に行った）"
              className="min-h-11 flex-1 rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 text-sm"
            />
            <button
              type="submit"
              disabled={addDayNote.isPending}
              className="min-h-11 shrink-0 rounded-full border border-[var(--accent)] px-4 text-sm font-medium text-[var(--accent)] disabled:opacity-50"
            >
              一言を追加
            </button>
          </form>
          {dayNoteError && (
            <p role="alert" className="mt-1.5 text-xs text-[var(--accent)]">
              {dayNoteError}
            </p>
          )}
        </section>

        {/* Day display toggle: list (with map) or 24h dial */}
        {day.data && segments.length > 0 && (
          <div
            className="mt-5 flex rounded-full border border-[var(--border)] bg-[var(--surface)] p-1"
            role="group"
            aria-label="1日の表示形式"
          >
            {(
              [
                { key: "list", label: "一覧と地図" },
                { key: "dial", label: "文字盤" },
              ] as const
            ).map((t) => (
              <button
                key={t.key}
                type="button"
                aria-pressed={dayDisplay === t.key}
                onClick={() => setDayDisplay(t.key)}
                className={`min-h-9 flex-1 rounded-full text-xs font-medium ${
                  dayDisplay === t.key
                    ? "bg-[var(--accent)] text-white"
                    : "text-[var(--dim)]"
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>
        )}

        {/* Map / 3D stay pillars */}
        {dayDisplay === "list" &&
          (() => {
          const pillarPlaces: PillarPlace[] = (
            namedPlaces.data?.places ?? []
          )
            .filter((p) => p.totalMinutes > 0)
            .map((p) => ({
              id: p.id,
              name: p.name,
              lat: p.lat,
              lng: p.lng,
              totalMinutes: p.totalMinutes,
              visitCount: p.visitDays,
            }));
          const showToggle = mapPlaces.length > 0 || pillarPlaces.length > 0;
          return (
            <div className="mt-5">
              {showToggle && (
                <div
                  className="mb-2 flex rounded-full border border-[var(--border)] bg-[var(--surface)] p-1"
                  role="group"
                  aria-label="地図表示の切り替え"
                >
                  {(
                    [
                      { key: "map", label: "地図" },
                      { key: "pillars", label: "滞在の柱（3D）" },
                    ] as const
                  ).map((t) => (
                    <button
                      key={t.key}
                      type="button"
                      aria-pressed={mapMode === t.key}
                      onClick={() => setMapMode(t.key)}
                      className={`min-h-9 flex-1 rounded-full text-xs font-medium ${
                        mapMode === t.key
                          ? "bg-[var(--accent)] text-white"
                          : "text-[var(--dim)]"
                      }`}
                    >
                      {t.label}
                    </button>
                  ))}
                </div>
              )}
              {mapMode === "pillars" ? (
                pillarsFailed ? (
                  <div className="rounded-[var(--radius)] border border-dashed border-[var(--border)] px-5 py-8 text-center">
                    <p className="text-sm leading-relaxed text-[var(--dim)]">
                      この端末では3D表示が使えませんでした。
                    </p>
                    <button
                      type="button"
                      onClick={() => {
                        setPillarsFailed(false);
                        setMapMode("map");
                      }}
                      className="mt-3 min-h-10 rounded-full border border-[var(--accent)] px-4 text-sm font-medium text-[var(--accent)]"
                    >
                      2D地図に戻る
                    </button>
                  </div>
                ) : pillarPlaces.length === 0 ? (
                  <div className="rounded-[var(--radius)] border border-dashed border-[var(--border)] px-5 py-8 text-center">
                    <p className="text-sm leading-relaxed text-[var(--dim)]">
                      名前つきの場所に滞在記録が貯まると、ここに滞在時間の柱が立ちます。
                    </p>
                  </div>
                ) : (
                  <>
                    <StayPillars3D
                      places={pillarPlaces}
                      onFallback={() => setPillarsFailed(true)}
                    />
                    <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
                      {pillarPlaces.map((p) => (
                        <li
                          key={p.id}
                          className="text-xs text-[var(--dim)]"
                        >
                          {p.name}：{fmtMinutes(p.totalMinutes)}（
                          {p.visitCount}日）
                        </li>
                      ))}
                    </ul>
                    <p className="mt-1 text-[11px] text-[var(--dim)]">
                      柱の高さは全期間の滞在時間、位置は実際の座標関係です。軌跡の線は引いていません。ドラッグで回転できます。
                    </p>
                  </>
                )
              ) : (
                <DayMap
                  places={mapPlaces}
                  mapKey={mapKey}
                  getRows={() => rowRefs.current}
                />
              )}
            </div>
          );
        })()}

        {/* Timeline */}
        <section aria-label="その日のタイムライン" className="mt-6">
          {photoNote && (
            <p role="status" className="mb-3 text-sm text-[var(--dim)]">
              {photoNote}
            </p>
          )}
          {day.isPending && (
            <p className="py-8 text-center text-sm text-[var(--dim)]">
              読み込んでいます…
            </p>
          )}
          {day.error && (
            <p className="py-8 text-center text-sm text-[var(--dim)]">
              読み込みに失敗しました。
              <button
                type="button"
                onClick={() => void day.refetch()}
                className="ml-2 underline"
              >
                もう一度試す
              </button>
            </p>
          )}
          {day.data && segments.length === 0 && (
            <div className="rounded-[var(--radius)] border border-dashed border-[var(--border)] px-5 py-10 text-center">
              <p className="text-sm leading-relaxed text-[var(--dim)]">
                この日の記録はまだありません。
                {isToday
                  ? "「現在地を取り込む」を押すと、今日の分から貯まり始めます。"
                  : "過去分は、下の「過去の取り込み」からGoogleの書き出しファイルを取り込むと表示されます。"}
              </p>
            </div>
          )}
          {day.data && segments.length > 0 && dayDisplay === "dial" && (
            <div className="mt-1">
              <DayDial day={day.data} date={date} />
            </div>
          )}
          {day.data && segments.length > 0 && dayDisplay === "list" && (
            <ol className="relative ml-3 border-l-2 border-[var(--border)]">
              {segments.map((seg) => {
                const stayIndex =
                  seg.kind === "stay" ? stays.indexOf(seg) : -1;
                return (
                  <li
                    key={seg.id}
                    ref={
                      seg.kind === "stay"
                        ? (el) => {
                            rowRefs.current[stayIndex] = el;
                          }
                        : undefined
                    }
                    className="relative pb-6 pl-6 last:pb-0"
                  >
                    <span
                      aria-hidden
                      className={`absolute -left-[9px] top-1 flex h-4 w-4 items-center justify-center rounded-full border-2 border-[var(--bg)] ${
                        seg.kind === "stay" && seg.source !== "provisional"
                          ? "bg-[var(--accent)]"
                          : "bg-[var(--dim)]"
                      }`}
                    />
                    {seg.kind === "stay" ? (
                      <div>
                        <div className="flex items-baseline gap-2">
                          {stayIndex >= 0 && (
                            <span className="flex h-5 w-5 shrink-0 translate-y-0.5 items-center justify-center rounded-full bg-[var(--accent)] text-[11px] font-semibold text-white">
                              {stayIndex + 1}
                            </span>
                          )}
                          <h3 className="font-serif text-xl leading-snug">
                            {seg.placeName ??
                              seg.address ??
                              (seg.source === "provisional"
                                ? "記録された場所"
                                : "滞在（場所の名前なし）")}
                          </h3>
                          {seg.source === "provisional" && (
                            <span className="shrink-0 translate-y-1 rounded-full border border-[var(--border)] bg-[var(--surface)] px-2 py-0.5 text-[11px] text-[var(--dim)]">
                              確定前
                            </span>
                          )}
                        </div>
                        {seg.source === "provisional" ? (
                          <p className="mt-1 text-sm text-[var(--dim)]">
                            {fmtTime(seg.startAt)}
                            {seg.startAt !== seg.endAt &&
                              ` 〜 ${fmtTime(seg.endAt)}`}{" "}
                            ・ 記録のみ（滞在確定前）
                          </p>
                        ) : (
                          <p className="mt-1 text-sm text-[var(--dim)]">
                            {fmtTime(seg.startAt)} 〜 {fmtTime(seg.endAt)} ・
                            滞在 {fmtDuration(seg.startAt, seg.endAt)}
                          </p>
                        )}
                        {seg.address && seg.placeName && (
                          <p className="mt-0.5 text-sm text-[var(--dim)]">
                            {seg.address}
                          </p>
                        )}
                        {!seg.placeName && (
                          <p className="mt-0.5 text-xs text-[var(--dim)]">
                            {seg.lat.toFixed(5)}, {seg.lng.toFixed(5)}
                          </p>
                        )}
                        {seg.source === "provisional" ? null : renaming?.id ===
                          seg.id ? (
                          <form
                            className="mt-3 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-3"
                            onSubmit={(e) => {
                              e.preventDefault();
                              if (!renameText.trim()) {
                                setRenameError("名前を入力してください。");
                                return;
                              }
                              setRenameError(null);
                              rename.mutate();
                            }}
                          >
                            <label
                              htmlFor="stay-name"
                              className="text-sm font-medium"
                            >
                              この場所の名前
                            </label>
                            <input
                              id="stay-name"
                              {...FIELDS.renameStay.name}
                              value={renameText}
                              onChange={(e) => setRenameText(e.target.value)}
                              placeholder="例：自宅、実家、行きつけの店"
                              className="mt-2 w-full rounded-lg border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-base"
                            />
                            {renameError && (
                              <p
                                role="alert"
                                className="mt-1.5 text-xs text-[var(--accent)]"
                              >
                                {renameError}
                              </p>
                            )}
                            <label className="mt-3 flex min-h-9 items-center gap-2 text-sm">
                              <input
                                type="checkbox"
                                checked={registerPlace}
                                onChange={(e) =>
                                  setRegisterPlace(e.target.checked)
                                }
                                className="h-5 w-5"
                              />
                              この名前を場所として登録し、近くの滞在にも自動で付ける
                            </label>
                            <div className="mt-3 flex gap-2">
                              <button
                                type="submit"
                                disabled={rename.isPending}
                                className="min-h-10 rounded-full bg-[var(--accent)] px-4 text-sm font-medium text-white disabled:opacity-50"
                              >
                                保存する
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setRenaming(null);
                                  setRenameError(null);
                                }}
                                className="min-h-10 rounded-full border border-[var(--border)] px-4 text-sm"
                              >
                                やめる
                              </button>
                            </div>
                          </form>
                        ) : (
                          <button
                            type="button"
                            onClick={() => {
                              setRenaming(seg);
                              setRenameText(seg.placeName ?? "");
                              setRenameError(null);
                            }}
                            className="mt-2 min-h-9 rounded-full border border-[var(--border)] bg-[var(--surface)] px-3 text-xs text-[var(--dim)]"
                          >
                            {seg.placeName ? "名前を変える" : "名前をつける"}
                          </button>
                        )}
                        {seg.photos.length > 0 && (
                          <div className="mt-3 flex flex-wrap gap-2">
                            {seg.photos.map((photo) => (
                              <PhotoThumb
                                key={photo.id}
                                photo={photo}
                                alt={`${seg.placeName ?? seg.address ?? "滞在場所"}の写真`}
                                disabled={deletePhoto.isPending}
                                onDelete={() => deletePhoto.mutate(photo.id)}
                              />
                            ))}
                          </div>
                        )}
                        {seg.notes.length > 0 && (
                          <ul className="mt-3 space-y-1.5">
                            {seg.notes.map((note) => (
                              <li
                                key={note.id}
                                className="flex items-start justify-between gap-2 rounded-lg bg-[var(--surface)] px-3 py-2"
                              >
                                <p className="font-serif text-sm leading-relaxed">
                                  {note.text}
                                </p>
                                <button
                                  type="button"
                                  aria-label="この一言を削除"
                                  disabled={deleteNote.isPending}
                                  onClick={() => deleteNote.mutate(note.id)}
                                  className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-sm leading-none text-[var(--dim)] disabled:opacity-50"
                                >
                                  ×
                                </button>
                              </li>
                            ))}
                          </ul>
                        )}
                        <div className="mt-2 flex flex-wrap gap-2">
                          <button
                            type="button"
                            disabled={photoBusy}
                            onClick={() => {
                              setPhotoTarget(seg);
                              setPhotoNote(null);
                              photoInputRef.current?.click();
                            }}
                            className="min-h-9 rounded-full border border-[var(--border)] bg-[var(--surface)] px-3 text-xs text-[var(--dim)] disabled:opacity-50"
                          >
                            写真を追加
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setNoteTarget(
                                noteTarget?.id === seg.id ? null : seg,
                              );
                              setStayNoteText("");
                              setStayNoteError(null);
                            }}
                            className="min-h-9 rounded-full border border-[var(--border)] bg-[var(--surface)] px-3 text-xs text-[var(--dim)]"
                          >
                            一言を追加
                          </button>
                        </div>
                        {noteTarget?.id === seg.id && (
                          <form
                            className="mt-2"
                            onSubmit={(e) => {
                              e.preventDefault();
                              if (!stayNoteText.trim()) {
                                setStayNoteError("一言を入力してください。");
                                return;
                              }
                              setStayNoteError(null);
                              addStayNote.mutate();
                            }}
                          >
                            <div className="flex gap-2">
                              <label
                                htmlFor={`stay-note-${seg.id}`}
                                className="sr-only"
                              >
                                この滞在への一言
                              </label>
                              <input
                                id={`stay-note-${seg.id}`}
                                {...FIELDS.addNote.text}
                                value={stayNoteText}
                                onChange={(e) => setStayNoteText(e.target.value)}
                                placeholder="この場所での一言"
                                autoFocus
                                className="min-h-10 flex-1 rounded-full border border-[var(--border)] bg-[var(--surface)] px-3 text-sm"
                              />
                              <button
                                type="submit"
                                disabled={addStayNote.isPending}
                                className="min-h-10 shrink-0 rounded-full bg-[var(--accent)] px-4 text-sm font-medium text-white disabled:opacity-50"
                              >
                                保存
                              </button>
                            </div>
                            {stayNoteError && (
                              <p
                                role="alert"
                                className="mt-1.5 text-xs text-[var(--accent)]"
                              >
                                {stayNoteError}
                              </p>
                            )}
                          </form>
                        )}
                      </div>
                    ) : (
                      <div>
                        <p className="text-base">
                          <span className="font-medium">
                            {activityLabel(seg.activityType)}
                          </span>
                          <span className="text-[var(--dim)]">
                            {" "}
                            ・ {fmtTime(seg.startAt)} 〜 {fmtTime(seg.endAt)} ・{" "}
                            {seg.distanceM != null
                              ? fmtDistance(seg.distanceM)
                              : "距離不明"}
                          </span>
                        </p>
                      </div>
                    )}
                  </li>
                );
              })}
            </ol>
          )}
        </section>

        {/* Photos whose stay is no longer displayed on this date */}
        {day.data && day.data.loosePhotos.length > 0 && (
          <section aria-label="場所に紐づいていない写真" className="mt-6">
            <h2 className="font-serif text-lg">この日の写真</h2>
            <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
              滞在の表示が変わったため、どの滞在にも紐づかなくなった写真です。
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              {day.data.loosePhotos.map((photo) => (
                <PhotoThumb
                  key={photo.id}
                  photo={photo}
                  alt="この日の写真"
                  disabled={deletePhoto.isPending}
                  onDelete={() => deletePhoto.mutate(photo.id)}
                />
              ))}
            </div>
          </section>
        )}

        <input
          ref={photoInputRef}
          type="file"
          accept="image/*"
          multiple
          aria-label="滞在場所の写真を選ぶ"
          className="hidden"
          onChange={(e) => {
            const files = e.target.files;
            if (files && files.length > 0) void onPhotoFiles(files);
            e.target.value = "";
          }}
        />
          </>
        )}

        <ImportPanel />

        {/* Named places */}
        {namedPlaces.data && namedPlaces.data.places.length > 0 && (
          <section aria-label="名前つきの場所" className="mt-10">
            <h2 className="font-serif text-lg">名前つきの場所</h2>
            <ul className="mt-3 divide-y divide-[var(--border)] rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]">
              {namedPlaces.data.places.map((place) => (
                <li
                  key={place.id}
                  className="flex items-center justify-between gap-3 px-4 py-3"
                >
                  <button
                    type="button"
                    onClick={() => setPlaceId(place.id)}
                    aria-label={`${place.name}の履歴を開く`}
                    className="min-w-0 flex-1 text-left"
                  >
                    <p className="text-base font-medium">{place.name}</p>
                    <p className="text-xs leading-relaxed text-[var(--dim)]">
                      {place.visitDays > 0
                        ? `滞在合計 ${fmtMinutes(place.totalMinutes)} ・ ${place.visitDays} 日${
                            place.lastDate
                              ? ` ・ 最終 ${place.lastDate.slice(5).replace("-", "/")}`
                              : ""
                          } ・ `
                        : ""}
                      {place.lat.toFixed(4)}, {place.lng.toFixed(4)} ・ 半径{" "}
                      {Math.round(place.radiusM)} m以内をこの名前で表示
                    </p>
                  </button>
                  <button
                    type="button"
                    aria-label={`${place.name}の登録を削除`}
                    onClick={() => deletePlace.mutate(place.id)}
                    className="min-h-9 shrink-0 rounded-full border border-[var(--border)] px-3 text-xs text-[var(--dim)]"
                  >
                    削除
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}

        {/* Import history */}
        {imports.data && imports.data.imports.length > 0 && (
          <section aria-label="取り込み履歴" className="mt-10">
            <h2 className="font-serif text-lg">取り込み履歴</h2>
            <ul className="mt-3 divide-y divide-[var(--border)] rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]">
              {imports.data.imports.map((imp) => (
                <li
                  key={imp.id}
                  className="flex items-center justify-between gap-3 px-4 py-3"
                >
                  <div>
                    <p className="text-base font-medium">{imp.fileName}</p>
                    <p className="text-xs text-[var(--dim)]">
                      {imp.format}／滞在・移動 {imp.segmentCount} 件・ポイント{" "}
                      {imp.pointCount} 件
                      {imp.firstDate && imp.lastDate
                        ? `／${imp.firstDate} 〜 ${imp.lastDate}`
                        : ""}
                    </p>
                  </div>
                  <button
                    type="button"
                    aria-label={`${imp.fileName}の取り込みを取り消す`}
                    onClick={() => deleteImport.mutate(imp.id)}
                    className="min-h-9 shrink-0 rounded-full border border-[var(--border)] px-3 text-xs text-[var(--dim)]"
                  >
                    取り消す
                  </button>
                </li>
              ))}
            </ul>
            <p className="mt-2 text-xs text-[var(--dim)]">
              取り消すと、その期間の取り込み分（滞在・移動とポイント）が削除されます。複数のファイルを重ねて取り込んだ期間はまとめて消えることがあります。
            </p>
          </section>
        )}
      </main>
    </div>
  );
}
