import React, { useEffect, useRef, useState } from "react";
import { supabase } from "./db.js";
import { getProfileIdFromUrl } from "./profileId.js";
import { upsertKnownProfile, removeKnownProfile } from "./profileRegistry.js";
import { generateScheduleId } from "./scheduleId.js";
import { getVariant, finalFormImage, stageImage, stageIndex, stageLabel, eggLabel, speciesLabel, computeCardStats, combineStats, combineLevel, levelFromPct, stageImageAt, stageCount, getGrandMasterCombo, speciesGroupsForTheme, GRAND_MASTER_COMBOS, STAT_LABELS, STAT_KEYS, STAT_MAX, MASTER_LEVEL } from "./mascots.js";
import { todayPendingSubjects, computeOverallStats } from "./progress.js";
import TestRecordsPage, { studyLogInBlob } from "./TestRecords.jsx";

const bg = "linear-gradient(180deg, #0B3D62 0%, #14588C 42%, #2E9BC7 78%, #6FCFEB 100%)";
// Backup PIN — always accepted alongside whatever PIN the parent set, in case
// they forget their own. Intentionally not a secret kept from the parent.
const MASTER_PIN = "5963";

// 集めたファミリアカードの並び順は3種類から選べる（下のカードグリッドの上に
// 切り替えボタンがある）。
// - lv: Lvが高い順だけで並べる。
// - species: 種族順 → 成長ステージ順（グランドマスター→マスター→アダルト→
//   インファント→ベイビー→エッグ）→ 色順（ノーマル→赤→青→緑）→ Lv順。
// - stage: 種族に関係なく成長ステージ順（グランドマスター→マスター→
//   アダルト→インファント→ベイビー→エッグ）だけで並べる（同ステージ内は
//   種族順→色順→Lv順で安定させる）。
// 種族順はmascots.jsでの定義順（男の子：ドラゴン→タイガー→フェニックス→フェンリル→
// グリフォン、女の子：ペガサス→フェアリー→マジカルキャット→スワンプリンセス→
// マーメイド）にそろえている。
const CARD_SPECIES_ORDER = ["ドラゴン", "タイガー", "フェニックス", "フェンリル", "グリフォン", "ペガサス", "フェアリー", "マジカルキャット", "スワンプリンセス", "マーメイド", "フェアリーフォックス", "クリスタルバタフライ"];

// "2026-09-22" -> "2026年9月22日"。想定外の形式ならそのまま返す。
function formatRedemptionDate(dateStr) {
  const parts = (dateStr || "").split("-").map(Number);
  if (parts.length !== 3 || parts.some((n) => Number.isNaN(n))) return dateStr || "";
  const [y, m, d] = parts;
  return `${y}年${m}月${d}日`;
}

function cardColorRank(variantName) {
  if (!variantName) return 0;
  if (variantName.includes("レッド")) return 1;
  if (variantName.includes("ブルー")) return 2;
  if (variantName.includes("グリーン")) return 3;
  // ノーマル・ゴールド・レインボー・イエローなど、赤/青/緑以外の色はまとめて先頭に。
  return 0;
}

function cardSpeciesRank(c) {
  if (!c.variant || !c.variant.species) return CARD_SPECIES_ORDER.length + 1;
  const idx = CARD_SPECIES_ORDER.indexOf(speciesLabel(c.variant.species));
  return idx === -1 ? CARD_SPECIES_ORDER.length : idx;
}

// 0 = グランドマスター（一番先）、1 = マスター、2以降 = アダルト→インファント→
// ベイビー→エッグの順に育成段階をさかのぼる。育成中カードは currentPct から
// 現在のステージを逆算する。
function cardStageRank(c) {
  if (c.grandMaster) return 0;
  if (c.isMaster) return 1;
  if (c.variant && c.variant.species && typeof c.currentPct === "number") {
    const idx = stageIndex(c.variant.species, c.currentPct);
    const count = stageCount(c.variant.species);
    return 1 + ((count - 1) - idx); // マスターとの距離が遠いほど後ろへ
  }
  return 99;
}

function cardSortKey(mode, c) {
  if (mode === "lv") return [-c.lv, cardSpeciesRank(c), cardStageRank(c), cardColorRank(c.variant && c.variant.name)];
  if (mode === "stage") return [cardStageRank(c), cardSpeciesRank(c), cardColorRank(c.variant && c.variant.name), -c.lv];
  // "species"（デフォルト）
  return [cardSpeciesRank(c), cardStageRank(c), cardColorRank(c.variant && c.variant.name), -c.lv];
}

function sortCollectedCards(cards, mode) {
  cards.sort((a, b) => {
    const ka = cardSortKey(mode, a);
    const kb = cardSortKey(mode, b);
    for (let i = 0; i < ka.length; i++) {
      if (ka[i] !== kb[i]) return ka[i] - kb[i];
    }
    return 0;
  });
}

// Counts by total stamp VALUE, matching computeOverallStats in progress.js
// — a "取り戻す" double-tap is worth 2, since it's covering a missed day
// as well as today's, not just counted as one stamp slot filled.
// ダイエット用：運動時間（分）を「2時間3分」の形に
function formatMinutes(min) {
  const m = Math.round(min || 0);
  return m >= 60 ? `${Math.floor(m / 60)}時間${m % 60 ? (m % 60) + "分" : ""}` : `${m}分`;
}


// 大人用：日常生活の分＝健康アプリの1日の合計 − その日のトレーニング分（日ごとに計算）
function dailyLifeInBlob(blob) {
  const ach = (blob && blob.achievements) || {};
  const subjects = (blob && blob.config && blob.config.subjects) || [];
  const train = {};
  Object.entries(ach).forEach(([k, day]) => {
    Object.entries(day || {}).forEach(([sid, v]) => {
      if (!v) return;
      const subj = subjects.find((x) => x.id === sid) || {};
      const t = train[k] || (train[k] = { steps: 0, kcal: 0 });
      if (subj.exType === "other") t.steps += Number(v.steps) || 0; // 歩数はその他トレーニングだけ
      t.kcal += Number(v.kcal) || 0;
    });
  });
  const life = { steps: 0, kcal: 0, any: false };
  [
    ["steps", blob && blob.steps],
    ["kcal", blob && blob.calories],
  ].forEach(([key, src]) => {
    Object.entries(src || {}).forEach(([k, n]) => {
      if (!(Number(n) > 0)) return;
      life.any = true;
      life[key] += Math.max(0, Number(n) - ((train[k] && train[k][key]) || 0));
    });
  });
  return life;
}

function countStampsInBlob(blob) {
  const completions = (blob && blob.completions) || {};
  const excused = (blob && blob.excused) || {};
  let n = 0;
  Object.entries(completions).forEach(([dKey, day]) => {
    Object.entries(day || {}).forEach(([subjId, v]) => {
      n += Math.min(2, Math.max(0, v || 0));
      // お休みスタンプ（親の合意で押す特殊スタンプ）は達成率には数えるが、
      // ★（交換・ステータス用のポイント）にはしない。
      if (excused[dKey] && excused[dKey][subjId] && (v || 0) >= 1) n -= 1;
    });
  });
  return Math.max(0, n);
}

// 今日の日付（端末のローカル時間）を "YYYY-MM-DD" で返す。
function localTodayKey() {
  const d = new Date();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${m}-${day}`;
}

// Sums up every day's achv entries (minutes/pages/problems) for a
// schedule, across every subject — used to show a "what they actually did"
// total on a completed schedule (e.g. ⏱120分 📖45ページ ✏️80問).
function totalAchievementsInBlob(blob) {
  const achievements = (blob && blob.achievements) || {};
  const totals = { minutes: 0, pages: 0, problems: 0, km: 0, steps: 0, kcal: 0, custom: [] };
  // 自由目標は項目名・単位がやることごとに違うので、「項目名＋単位」ごとに合計する
  const subjects = (blob && blob.config && blob.config.subjects) || [];
  const customMap = {};
  Object.values(achievements).forEach((day) => {
    Object.entries(day || {}).forEach(([subjId, vals]) => {
      if (!vals) return;
      totals.minutes += Number(vals.minutes) || 0;
      totals.pages += Number(vals.pages) || 0;
      totals.problems += Number(vals.problems) || 0;
      totals.km += Number(vals.km) || 0;
      // 歩数はその他トレーニングだけ数える（ウォーキング等に前に自動入力された分は除く）
      const sSubj = subjects.find((x) => x.id === subjId);
      if (sSubj && sSubj.exType === "other") totals.steps += Number(vals.steps) || 0;
      totals.kcal += Number(vals.kcal) || 0;
      const n = Number(vals.custom) || 0;
      if (n > 0) {
        const subj = subjects.find((x) => x.id === subjId) || {};
        const label = (subj.customLabel || "").trim();
        const unit = (subj.customUnit || "").trim();
        const key = `${label}|${unit}`;
        if (!customMap[key]) customMap[key] = { label, unit, total: 0 };
        customMap[key].total += n;
      }
    });
  });
  totals.custom = Object.values(customMap).map((c) => ({ ...c, total: Math.round(c.total * 100) / 100 }));
  return totals;
}

function customTotalsText(t) {
  return ((t && t.custom) || []).map((c) => `🎯${c.label ? c.label + " " : ""}${c.total}${c.unit}`);
}

const BIRTH_YEAR_OPTIONS = Array.from({ length: 97 }, (_, i) => 2026 - i); // 2026 down to 1930
const BIRTH_MONTH_OPTIONS = Array.from({ length: 12 }, (_, i) => i + 1);
const BIRTH_DAY_OPTIONS = Array.from({ length: 31 }, (_, i) => i + 1);

const dateSelectStyle = {
  flex: 1,
  minWidth: 0,
  padding: "10px 4px",
  borderRadius: 10,
  border: "2px solid #BFE3F0",
  fontSize: 14,
  fontFamily: "inherit",
  background: "#fff",
  color: "#0B3D62",
  fontWeight: 700,
};
const dateSelectYearStyle = { ...dateSelectStyle, flex: 1.6, minWidth: 70, padding: "10px 2px" };

// Year / month / day as three drum-roll <select> wheels instead of a native
// date input — some browsers only let year+month scroll and make day a
// separate calendar tap, so this keeps all three consistently quick.
//
// Keeps its own y/m/d state (seeded once from `value`) instead of deriving
// it fresh from `value` on every render. Deriving from `value` meant that
// picking just the year (with month/day still unset) sent onChange("") to
// the parent — which fed back in as an empty `value` and wiped the just
// -picked year right back out, so nothing seemed to "stick" until all
// three happened to be chosen in the same tick.
function BirthdateSelects({ value, onChange }) {
  const [iy, im, id] = (value || "").split("-");
  const [y, setY] = useState(iy || "");
  const [m, setM] = useState(im ? Number(im) : "");
  const [d, setD] = useState(id ? Number(id) : "");

  function update(ny, nm, nd) {
    setY(ny);
    setM(nm);
    setD(nd);
    if (ny && nm && nd) onChange(`${ny}-${String(nm).padStart(2, "0")}-${String(nd).padStart(2, "0")}`);
    else onChange("");
  }
  return (
    <div style={{ display: "flex", gap: 6 }}>
      <select value={y} onChange={(e) => update(e.target.value, m, d)} style={dateSelectYearStyle}>
        <option value="">年</option>
        {BIRTH_YEAR_OPTIONS.map((yy) => (
          <option key={yy} value={yy}>
            {yy}
          </option>
        ))}
      </select>
      <select value={m} onChange={(e) => update(y, e.target.value ? Number(e.target.value) : "", d)} style={dateSelectStyle}>
        <option value="">月</option>
        {BIRTH_MONTH_OPTIONS.map((mm) => (
          <option key={mm} value={mm}>
            {mm}
          </option>
        ))}
      </select>
      <select value={d} onChange={(e) => update(y, m, e.target.value ? Number(e.target.value) : "")} style={dateSelectStyle}>
        <option value="">日</option>
        {BIRTH_DAY_OPTIONS.map((dd) => (
          <option key={dd} value={dd}>
            {dd}
          </option>
        ))}
      </select>
    </div>
  );
}

function freshProfile() {
  return { name: "", birthdate: "", pin: "", rewards: [], redemptions: [] };
}

// 期間の表示（例：2026/10/1 〜 10/31、年をまたぐときは 2025/12/1 〜 2026/1/31）
function periodText(start, end) {
  const [y1, m1, d1] = start.split("-").map(Number);
  const [y2, m2, d2] = end.split("-").map(Number);
  return `${y1}/${m1}/${d1} 〜 ${y1 === y2 ? "" : `${y2}/`}${m2}/${d2}`;
}

export default function ProfileRoot() {
  const profileId = getProfileIdFromUrl();
  const [loaded, setLoaded] = useState(false);
  const [exists, setExists] = useState(false);
  const [profile, setProfile] = useState(freshProfile());
  const [schedules, setSchedules] = useState([]); // [{id, title, theme, stamps}]
  const [showAllSchedules, setShowAllSchedules] = useState(false); // 「つながっているスケジュール」を5件超えて全部表示中か
  const [showAllCompleted, setShowAllCompleted] = useState(false); // 「完了したスケジュール」を5件超えて全部表示中か
  const [cardSortMode, setCardSortMode] = useState("species"); // "lv" | "species" | "stage" — ファミリアカードの並び順
  const [zukanPage, setZukanPage] = useState(false); // ファミリアずかんを表示中かどうか
  const [breedPage, setBreedPage] = useState(false); // 配合ページを表示中かどうか
  const [testPage, setTestPage] = useState(false); // テストの記録ページを表示中かどうか
  const [openCardId, setOpenCardId] = useState(null); // card.id currently open in the detail view
  const [view, setView] = useState("main"); // main | editProfile | rewards
  const [redeemTarget, setRedeemTarget] = useState(null); // reward | null
  const [rewardClaimTarget, setRewardClaimTarget] = useState(null); // 完了スケジュールのご褒美を交換しようとしているスケジュール
  const [redeemedInfo, setRedeemedInfo] = useState(null); // { name, cost, balanceAfter } | null — success popup after redeeming
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [gateTarget, setGateTarget] = useState(null); // "rewards" | "editProfile" | "createSchedule" | "ackRedemption" | null
  const [pendingCreateTheme, setPendingCreateTheme] = useState(null); // themeKey chosen before the gate, for "createSchedule"
  const [pendingAckId, setPendingAckId] = useState(null); // redemption id awaiting the gate, for "ackRedemption"
  const [pendingCancelId, setPendingCancelId] = useState(null); // redemption id awaiting the gate, for "cancelRedemption"
  // 交換・配合・ステータス割り振りなど、「操作そのもの」を暗証番号の後に実行するための枠。
  const gateActionRef = useRef(null); // { fn, resolve } | null
  const [gateLabel, setGateLabel] = useState(""); // 「景品と交換する」など、確認画面に出す操作名
  const [showGatePin, setShowGatePin] = useState(false);
  const [showGateConfirm, setShowGateConfirm] = useState(false);
  const [showHistory, setShowHistory] = useState(false); // 交換履歴モーダル
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    (async () => {
      try {
        const { data } = await supabase.from("profiles").select("blob").eq("id", profileId).maybeSingle();
        if (data && data.blob) {
          setProfile({ ...freshProfile(), ...data.blob });
          setExists(true);
          upsertKnownProfile({ id: profileId, name: data.blob.name || "" });
          await loadSchedules();
        } else {
          setView("editProfile");
        }
      } catch (e) {
        setView("editProfile");
      }
      setLoaded(true);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function loadSchedules() {
    try {
      const { data } = await supabase
        .from("schedules")
        .select("id, blob")
        .eq("blob->config->>profileId", profileId);
      const list = (data || [])
        .filter((row) => row.blob && row.blob.config)
        .map((row) => {
          const stats = computeOverallStats(row.blob.config, row.blob.completions);
          return {
            id: row.id,
            title: row.blob.config.title,
            theme: row.blob.config.theme || "girl",
            convertedFrom: row.blob.config.convertedFrom || null,
            startDate: row.blob.config.startDate || "",
            endDate: row.blob.config.endDate || "",
            stamps: countStampsInBlob(row.blob),
            life: dailyLifeInBlob(row.blob), // 大人用：日常生活の分（トレーニング分は achvTotals）
            awardedCard: row.blob.config.awardedCard || null,
            // ファミリアが登場する条件：30日以上 かつ やること2つ以上
            cardEligible: (() => {
              const c = row.blob.config;
              if (!c.startDate || !c.endDate) return false;
              const d = Math.round((new Date(c.endDate).getTime() - new Date(c.startDate).getTime()) / 86400000) + 1;
              return d >= 30 && (c.subjects || []).length >= 2;
            })(),
            mascotVariant: row.blob.config.mascotVariant || null,
            mascotName: row.blob.config.mascotName || "",
            currentPct: stats.pct,
            reward: (row.blob.config.reward || "").trim(),
            goalReached: stats.need > 0 && stats.done >= stats.need,
            pendingToday: todayPendingSubjects(row.blob.config, row.blob.completions),
            // 全部達成したもの、または予定していた期限（終了日）が過ぎたものは
            // スタンプが足りていなくても「完了」扱いにする。
            completed:
              (stats.need > 0 && stats.done >= stats.need) ||
              (!!row.blob.config.endDate && row.blob.config.endDate < localTodayKey()),
            achvTotals: totalAchievementsInBlob(row.blob),
            // テストの記録用：日付・やること名・勉強時間（分）
            studyLog: studyLogInBlob(row.blob),
            doNames: row.blob.config.theme === "diet" ? [] : (row.blob.config.subjects || []).map((x) => (x.name || "").trim()).filter(Boolean),
          };
        });
      setSchedules(list);
    } catch (e) {}
  }

  async function saveProfile(next) {
    await supabase.from("profiles").upsert({ id: profileId, blob: next, updated_at: new Date().toISOString() });
    setProfile(next);
    setExists(true);
    upsertKnownProfile({ id: profileId, name: next.name || "" });
  }

  async function handleCreateOrEditProfile(name, birthdate, pin, gender) {
    const next = { ...profile, name: name.trim(), birthdate, pin: (pin || "").trim() };
    // 男の子／女の子は一度決めたら変更不可（未設定の古いスタンプ帳だけ後から設定できる）
    if (!profile.gender && (gender === "boy" || gender === "girl" || gender === "diet")) next.gender = gender;
    await saveProfile(next);
    setView("main");
    if (!exists) await loadSchedules();
  }

  function handleCreateSchedule(themeKey) {
    // 大人用（ダイエット）はどのスタンプ帳でも作れる。それ以外はスタンプ帳の種類に合わせる
    // 大人用（ダイエット）スケジュールはどのスタンプ帳でも作れる。
    // 大人用スタンプ帳では、子ども用デザイン（女の子／男の子）のスケジュールも作れる。
    if (bookGender && bookGender !== "diet" && themeKey !== "diet") themeKey = bookGender;
    const id = generateScheduleId();
    window.location.href = `${window.location.pathname}?id=${id}&theme=${themeKey}&profileId=${profileId}`;
  }

  async function handleDeleteProfile() {
    setDeleting(true);
    try {
      await supabase.from("profiles").delete().eq("id", profileId);
    } catch (e) {}
    removeKnownProfile(profileId);
    window.location.href = window.location.pathname;
  }

  function requestParentGate(target, extra) {
    setGateTarget(target);
    if (target === "createSchedule") setPendingCreateTheme(extra);
    else if (target === "ackRedemption") setPendingAckId(extra);
    else if (target === "cancelRedemption") setPendingCancelId(extra);
    if (profile.pin && profile.pin.length > 0) {
      setShowGatePin(true);
    } else {
      setShowGateConfirm(true);
    }
  }

  // 暗証番号（未設定なら確認画面）を通ったあとに fn を実行する。
  // 実行できたら true、キャンセルされたら false で解決する Promise を返す。
  function askParent(label, fn) {
    return new Promise((resolve) => {
      gateActionRef.current = { fn, resolve };
      setGateLabel(label);
      setGateTarget("action");
      if (profile.pin && profile.pin.length > 0) setShowGatePin(true);
      else setShowGateConfirm(true);
    });
  }

  function handleGateSuccess() {
    setShowGatePin(false);
    setShowGateConfirm(false);
    if (gateTarget === "action") {
      const a = gateActionRef.current;
      gateActionRef.current = null;
      if (a) Promise.resolve(a.fn()).then(() => a.resolve(true), () => a.resolve(false));
    } else if (gateTarget === "createSchedule") {
      if (pendingCreateTheme) handleCreateSchedule(pendingCreateTheme);
    } else if (gateTarget === "ackRedemption") {
      if (pendingAckId) handleAcknowledgeRedemption(pendingAckId);
    } else if (gateTarget === "cancelRedemption") {
      if (pendingCancelId) handleCancelRedemption(pendingCancelId);
    } else if (gateTarget) {
      setView(gateTarget);
    }
    setGateTarget(null);
    setPendingCreateTheme(null);
    setPendingAckId(null);
    setPendingCancelId(null);
  }

  function handleGateCancel() {
    setShowGatePin(false);
    setShowGateConfirm(false);
    if (gateActionRef.current) {
      gateActionRef.current.resolve(false);
      gateActionRef.current = null;
    }
    setGateTarget(null);
    setPendingCreateTheme(null);
    setPendingAckId(null);
    setPendingCancelId(null);
  }

  // 保護者が実際に景品を手渡したことを確認する「受領印」。子供が勝手に
  // 押せないよう、こちらもPIN/確認ゲート経由でのみ呼ばれる。
  async function handleAcknowledgeRedemption(id) {
    const next = {
      ...profile,
      redemptions: (profile.redemptions || []).map((r) =>
        r.id === id ? { ...r, acknowledgedAt: new Date().toISOString() } : r
      ),
    };
    await saveProfile(next);
  }

  // 受領印を押す前の交換を取り消す（記録ごと削除して★を返す）。押した後は
  // 取り消せない — 一覧側で受領印済みの行にはこのボタン自体を出さない。
  async function handleCancelRedemption(id) {
    const next = {
      ...profile,
      redemptions: (profile.redemptions || []).filter((r) => r.id !== id),
    };
    await saveProfile(next);
  }

  const totalEarned = schedules.reduce((sum, s) => sum + s.stamps, 0);

  // ⭐ ステータス割り振り用のプール。景品交換用の available（totalEarned -
  // totalSpent、下の方で計算）とは完全に別勘定 — ステータスに振っても交換
  // できる★は減らないし、景品と交換してもステータスに振れる★は減らない。
  // どちらも totalEarned から独立に差し引かれる。
  const totalAllocatedStars = Object.values(profile.statAllocations || {}).reduce(
    (sum, alloc) => sum + STAT_KEYS.reduce((s2, k) => s2 + (alloc[k] || 0), 0),
    0
  );
  const starsForStats = totalEarned - totalAllocatedStars;

  // Adds a card's saved stat-point allocation (if any) on top of its
  // computed base stats, capped the same way computeCardStats/combineStats
  // already cap everything else.
  function applyStatAllocation(cardId, stats) {
    const alloc = (profile.statAllocations || {})[cardId];
    if (!alloc) return stats;
    const out = { ...stats };
    STAT_KEYS.forEach((k) => {
      const cap = k === "hp" || k === "mp" ? STAT_MAX.hp : STAT_MAX.power;
      out[k] = Math.min(cap, out[k] + (alloc[k] || 0));
    });
    return out;
  }

  // Schedules that still have at least one of today's stamps un-pressed —
  // surfaced at the top of the page as a reminder.
  const pendingSchedules = schedules.filter((s) => s.pendingToday && s.pendingToday.length > 0);

  // Schedules that reached 100% — shown as a small trophy list with what
  // was actually earned/done on each one.
  // 完了したスケジュールは、日付の新しい順（終了日→開始日の新しい順）に並べる
  const completedSchedules = schedules
    .filter((s) => s.completed)
    .sort((a, b) => (b.endDate || "").localeCompare(a.endDate || "") || (b.startDate || "").localeCompare(a.startDate || ""));

  // このスタンプ帳の性別。設定済みならそれ、古いスタンプ帳（未設定）は
  // 既存スケジュールがすべて同じ側ならそれに合わせる。混在・空なら null（制限なし）。
  // 大人用（ダイエット）スケジュールはどの種類のスタンプ帳にも足せるので、
  // 種類の推定には使わない（女の子用＋大人用の古いスタンプ帳は「女の子用」のまま）。
  // 女の子用／男の子用から大人用に変えたスケジュールは、元の種類で数える
  const inferredThemes = Array.from(new Set(schedules.map((s) => (s.theme === "diet" ? s.convertedFrom : s.theme)).filter((t) => t && t !== "diet")));
  const bookGender =
    profile.gender === "boy" || profile.gender === "girl" || profile.gender === "diet"
      ? profile.gender
      : inferredThemes.length === 1
      ? inferredThemes[0]
      : inferredThemes.length === 0 && schedules.length > 0
      ? "diet"
      : null;
  // このスタンプ帳に大人用（ダイエット）スケジュールがあるか
  const hasDietSchedules = bookGender === "diet" || schedules.some((s) => s.theme === "diet");

  // Still-in-progress schedules — shown in "つながっているスケジュール".
  // Completed ones are checked via 完了したスケジュール instead, not here.
  const activeSchedules = schedules.filter((s) => !s.completed);

  // Cards earned across every schedule linked to this stamp book, grouped
  // by theme+color so getting the same dragon/pegasus twice shows as
  // "ブルードラゴン ×2" instead of two separate entries.
  // Every card actually earned, one entry per completed+card-eligible
  // schedule (not grouped) — breeding needs to pick two *specific* cards,
  // and each one's stats depend on how many stars it was earned with, so
  // two cards that look the same (same species+color) can still have
  // different stats.
  // If this card was used as a ベース in a 配合 that matched a Grand Master
  // combo, its name/art switch to the fusion result — the new art has no
  // hue-rotate tint (it's bespoke, pre-colored artwork, same idea as the
  // fairyGreen/swampGreen variants), so filter is forced off when real art
  // exists. Without art yet, it falls back to the usual ⚗️ placeholder.
  function applyGrandMaster(override, variant, fallbackLabel, fallbackImgSrc) {
    const gm = override && override.grandMaster;
    if (!gm) return { variant, label: fallbackLabel, imgSrc: fallbackImgSrc, grandMaster: false };
    return {
      variant,
      label: gm.name,
      imgSrc: gm.img,
      grandMaster: true,
    };
  }

  const myCards = schedules
    .filter((s) => s.awardedCard && !(profile.consumedScheduleCards || []).includes(s.id))
    .map((s) => {
      const cardTheme = s.awardedCard.theme || s.theme || "girl";
      const variant = getVariant(cardTheme, s.awardedCard.variant);
      const stars = typeof s.awardedCard.stars === "number" ? s.awardedCard.stars : s.stamps;
      // A schedule that's actually earned a card is by definition 100%
      // done, so it's naturally Lv.20 (Master) — unless it's been used as
      // a ベース (base) in 配合 before, in which case its Lv/stats were
      // upgraded in place and are stored as an override.
      const override = (profile.cardOverrides && profile.cardOverrides[s.id]) || null;
      const lv = override ? override.lv : MASTER_LEVEL;
      const stats = applyStatAllocation(`sched:${s.id}`, override ? override.stats : computeCardStats(variant.species, lv));
      const disp = applyGrandMaster(override, variant, s.mascotName || variant.name, finalFormImage(cardTheme, s.awardedCard.variant));
      return {
        id: `sched:${s.id}`,
        source: "schedule",
        scheduleId: s.id,
        theme: cardTheme,
        variant: disp.variant,
        imgSrc: disp.imgSrc,
        stars,
        lv,
        isMaster: true,
        grandMaster: disp.grandMaster,
        combinedFrom: (override && override.combinedFrom) || [],
        stats,
        label: disp.label,
        // The name the kid gave it — independent of label, which switches
        // to the Grand Master fusion's own name once combined.
        givenName: s.mascotName || variant.name,
        fromTitle: s.title,
        earnedAt: s.awardedCard.earnedAt || "",
        startDate: s.startDate,
        endDate: s.endDate,
        achvTotals: s.achvTotals,
      };
    });

  // Pets still growing (not yet awarded — the schedule hasn't reached
  // 100%, or hasn't crossed the 30-day/50-stamp card threshold yet) — the
  // kid can still see them here at their current stage while working
  // toward it, using whatever name they've already given it. Falls back
  // to the theme's first variant if a schedule somehow never got a
  // mascotVariant assigned (e.g. older data from before that existed),
  // rather than silently disappearing from this list.
  const growingCards = schedules
    .filter((s) => !s.awardedCard && !(profile.consumedScheduleCards || []).includes(s.id))
    // 条件（30日以上・やること2つ以上）を満たさないスケジュールにはキャラは登場しない
    .filter((s) => s.cardEligible || (profile.cardOverrides && profile.cardOverrides[s.id]))
    .map((s) => {
      const variant = getVariant(s.theme, s.mascotVariant);
      const hatched = stageIndex(variant.species, s.currentPct) > 0;
      // A schedule can reach 100% progress without hitting the 30日/50スタンプ
      // threshold that awards an official card — it's still visually at the
      // Master stage, so it should be breedable too, not stuck forever just
      // because it was never "awarded". Once it's been used as a ベース in
      // 配合, its boosted Lv/stats are stored the same way an awarded card's
      // are (keyed by schedule id), so we check for that override here too.
      const reachedMaster = stageIndex(variant.species, s.currentPct) >= stageCount(variant.species) - 1;
      const override = (profile.cardOverrides && profile.cardOverrides[s.id]) || null;
      const lv = override ? override.lv : levelFromPct(s.currentPct);
      const stats = applyStatAllocation(`growing:${s.id}`, override ? override.stats : computeCardStats(variant.species, lv));
      const disp = applyGrandMaster(
        override,
        variant,
        hatched ? s.mascotName || variant.name : eggLabel(variant),
        stageImage(variant.species, s.currentPct)
      );
      return {
        id: `growing:${s.id}`,
        source: "growing",
        scheduleId: s.id,
        theme: s.theme,
        variant: disp.variant,
        imgSrc: disp.imgSrc,
        // Still an egg — don't give away which species it'll hatch into.
        label: disp.label,
        givenName: hatched ? s.mascotName || variant.name : null,
        fromTitle: s.title,
        startDate: s.startDate,
        endDate: s.endDate,
        currentPct: s.currentPct,
        lv,
        isMaster: override ? true : reachedMaster,
        grandMaster: disp.grandMaster,
        combinedFrom: (override && override.combinedFrom) || [],
        stats,
        stamps: s.stamps,
      };
    });

  // Cards produced by combining two others (配合) — stored on the profile
  // itself since they aren't tied to any one schedule. Always Master-tier
  // (breedable again) once created; updated in place if later used as a
  // ベース (base) themselves.
  const bredCards = (profile.bredCards || []).map((c) => ({
    id: `bred:${c.id}`,
    bredId: c.id,
    source: "bred",
    theme: null,
    variant: null,
    imgSrc: null,
    stars: null,
    lv: typeof c.lv === "number" ? c.lv : MASTER_LEVEL,
    isMaster: true,
    combinedFrom: c.combinedFrom || [],
    stats: applyStatAllocation(`bred:${c.id}`, c.stats),
    label: c.name,
    fromTitle: c.parentLabel,
    earnedAt: c.createdAt || "",
  }));

  const allCards = [...myCards, ...growingCards, ...bredCards].filter(
    (c) => !bookGender || bookGender === "diet" || !c.theme || c.theme === bookGender || c.theme === "diet"
  );
  sortCollectedCards(allCards, cardSortMode);
  // 配合に使えるのは「完了したスケジュール」に紐づくカードだけ（育成中のスケジュールのカードは対象外）。
  // 配合で生まれたスケジュールを持たないカード（bred）は、そのまま対象。
  const completedIds = new Set(schedules.filter((s) => s.completed).map((s) => s.id));
  const breedable = allCards.filter((c) => c.source === "bred" || completedIds.has(c.scheduleId));
  const masterCards = breedable.filter((c) => c.isMaster);
  // 途中までしか育っていないカード（サブ＝材料専用。ステータスとLVだけ加算され、進化には関わらない）
  const partialCards = breedable.filter((c) => !c.isMaster && c.source === "growing" && c.lv > 0);

  const totalSpent = (profile.redemptions || []).reduce((sum, r) => sum + r.cost, 0);
  const available = totalEarned - totalSpent;

  // 配合 (breeding): ベース (base) keeps existing as one card, upgraded
  // in place with the combined Lv/stats; サブ (sub, the material) is
  // consumed — removed from the collection entirely. No third card is
  // created. If both sides are still their original, un-fused species and
  // that pair has a グランドマスター combo entry, the base's name/art also
  // switch to the fusion result. The sub's own schedule info and growth
  // history are kept (combinedFrom) so the detail view can still show them
  // afterwards, alongside anything the sub had itself already absorbed.
  async function handleFinalizeBreed(baseId, subId) {
    const base = allCards.find((c) => c.id === baseId);
    const sub = allCards.find((c) => c.id === subId);
    if (!base || !sub || !base.isMaster) return;
    if (!sub.isMaster && !(sub.source === "growing" && sub.lv > 0)) return;
    const newLv = combineLevel(base.lv, sub.lv);
    const newStats = combineStats(base.stats, sub.stats);
    const combo =
      sub.isMaster && base.variant && sub.variant && !base.grandMaster ? getGrandMasterCombo(base.variant.species, sub.variant.species) : null;
    const existingGm = profile.cardOverrides && profile.cardOverrides[base.scheduleId] && profile.cardOverrides[base.scheduleId].grandMaster;
    const existingCombined =
      base.source === "bred"
        ? ((profile.bredCards || []).find((c) => c.id === base.bredId) || {}).combinedFrom || []
        : (profile.cardOverrides && profile.cardOverrides[base.scheduleId] && profile.cardOverrides[base.scheduleId].combinedFrom) || [];
    const subOwnRecord = sub.variant
      ? [
          {
            variant: sub.variant,
            stageIdx: sub.source === "growing" ? stageIndex(sub.variant.species, sub.currentPct) : stageCount(sub.variant.species) - 1,
            fromTitle: sub.fromTitle,
            startDate: sub.startDate,
            endDate: sub.endDate,
            stars: sub.source === "schedule" ? sub.stars : sub.stamps,
            earnedAt: sub.earnedAt || "",
            label: sub.givenName || sub.label,
          },
        ]
      : [];
    const combinedFrom = [...existingCombined, ...(sub.combinedFrom || []), ...subOwnRecord];

    let next = { ...profile };
    if (base.source === "schedule" || base.source === "growing") {
      next.cardOverrides = {
        ...(next.cardOverrides || {}),
        [base.scheduleId]: { lv: newLv, stats: newStats, grandMaster: combo || existingGm || null, combinedFrom },
      };
    } else if (base.source === "bred") {
      next.bredCards = (next.bredCards || []).map((c) => (c.id === base.bredId ? { ...c, lv: newLv, stats: newStats, combinedFrom } : c));
    }
    if (sub.source === "schedule" || sub.source === "growing") {
      next.consumedScheduleCards = [...(next.consumedScheduleCards || []), sub.scheduleId];
    } else if (sub.source === "bred") {
      next.bredCards = (next.bredCards || []).filter((c) => c.id !== sub.bredId);
    }
    await saveProfile(next);
  }

  // ⭐ ステータス割り振りの確定処理 — 既存の割り振り分に今回の増分を足し込む
  // （上書きではなく加算）。カードは常に card.id（例: "sched:abc123"）で
  // 引く。
  async function handleAllocateStats(cardId, deltas) {
    const current = (profile.statAllocations && profile.statAllocations[cardId]) || {};
    const merged = { ...current };
    STAT_KEYS.forEach((k) => {
      merged[k] = (merged[k] || 0) + (deltas[k] || 0);
    });
    const next = { ...profile, statAllocations: { ...(profile.statAllocations || {}), [cardId]: merged } };
    await saveProfile(next);
  }

  // 全部達成したスケジュールの「ご褒美」との交換。★は使わない（cost 0）。
  // 交換履歴に同じ形で残り、受領印・取り消しもそちらと同じ仕組みで扱う。
  function redemptionForSchedule(scheduleId) {
    return (profile.redemptions || []).find((r) => r.scheduleId === scheduleId) || null;
  }

  async function handleClaimScheduleReward(sch) {
    if (!sch || !sch.reward || redemptionForSchedule(sch.id)) {
      setRewardClaimTarget(null);
      return;
    }
    const next = {
      ...profile,
      redemptions: [
        ...(profile.redemptions || []),
        {
          id: generateScheduleId(6),
          rewardId: `schedule:${sch.id}`,
          rewardName: sch.reward,
          cost: 0,
          date: new Date().toISOString().slice(0, 10),
          kind: "scheduleReward",
          scheduleId: sch.id,
          scheduleTitle: sch.title || "",
        },
      ],
    };
    await saveProfile(next);
    setRewardClaimTarget(null);
    setRedeemedInfo({ name: sch.reward, cost: 0, balanceAfter: available, isScheduleReward: true });
  }

  async function handleRedeem(reward) {
    if (available < reward.cost) return;
    const balanceAfter = available - reward.cost;
    const next = {
      ...profile,
      redemptions: [
        ...(profile.redemptions || []),
        {
          id: generateScheduleId(6),
          rewardId: reward.id,
          rewardName: reward.name,
          cost: reward.cost,
          date: new Date().toISOString().slice(0, 10),
          balanceAfter,
        },
      ],
    };
    await saveProfile(next);
    setRedeemTarget(null);
    setRedeemedInfo({ name: reward.name, cost: reward.cost, balanceAfter });
  }



  if (!loaded) {
    return (
      <div style={{ minHeight: "100vh", background: bg, display: "flex", alignItems: "center", justifyContent: "center" }}>
        <div style={{ color: "#fff", fontSize: 18 }}>読み込み中…</div>
      </div>
    );
  }

  if (view === "editProfile") {
    return (
      <>
        <ProfileSetupScreen
          initial={profile}
          isNew={!exists}
          onSave={handleCreateOrEditProfile}
          onCancel={exists ? () => setView("main") : null}
          onRequestDelete={exists ? () => setShowDeleteConfirm(true) : null}
        />
        {showDeleteConfirm && (
          <div style={overlayStyle}>
            <div style={modalCardStyle}>
              <h3 style={{ margin: "0 0 10px", fontSize: 20, color: "#0B3D62" }}>このスタンプ帳を削除しますか？</h3>
              <p style={{ fontSize: 14.5, color: "#4a6c85", lineHeight: 1.6, marginBottom: 20 }}>
                「{profile.name || "スタンプ帳"}」を削除します。たまったスタンプの記録・景品・交換履歴はすべて消え、元に戻せません。
                <br />
                （つながっているスケジュール自体は消えず、そのまま個別に残ります）
              </p>
              <div style={{ display: "flex", gap: 10 }}>
                <button onClick={() => setShowDeleteConfirm(false)} disabled={deleting} style={{ ...modalBtnStyle, background: "#fff", color: "#5a7d94", border: "2px solid #d7ecf3" }}>
                  やめる
                </button>
                <button onClick={handleDeleteProfile} disabled={deleting} style={{ ...modalBtnStyle, background: "#E0526B", color: "#fff", border: "none" }}>
                  {deleting ? "削除中…" : "削除する"}
                </button>
              </div>
            </div>
          </div>
        )}
      </>
    );
  }

  if (view === "rewards") {
    return (
      <RewardsEditor
        rewards={profile.rewards || []}
        onSave={async (rewards) => {
          await saveProfile({ ...profile, rewards });
          setView("main");
        }}
        onCancel={() => setView("main")}
      />
    );
  }

  const gateModalsJsx = (
    <>
      {showGateConfirm && (
        <div style={{ ...overlayStyle, zIndex: 3000 }}>
          <div style={modalCardStyle}>
            <h3 style={{ margin: "0 0 10px", fontSize: 20, color: "#0B3D62" }}>保護者の方へ</h3>
            <p style={{ fontSize: 15, color: "#4a6c85", lineHeight: 1.6, marginBottom: 20 }}>
              ここから先は{gateTarget === "action" ? `${gateLabel}こと` : gateTarget === "rewards" ? "景品リストを編集" : gateTarget === "createSchedule" ? "新しいスケジュールを作成" : gateTarget === "ackRedemption" ? "受領印を押す（景品を渡したことを記録する）" : gateTarget === "cancelRedemption" ? "この交換を取り消す（★を返す）" : "プロフィールの設定を変更"}できます。保護者の方が操作していますか？
            </p>
            <div style={{ display: "flex", gap: 10 }}>
              <button onClick={handleGateCancel} style={{ ...modalBtnStyle, background: "#fff", color: "#5a7d94", border: "2px solid #d7ecf3" }}>
                やめる
              </button>
              <button onClick={handleGateSuccess} style={{ ...modalBtnStyle, background: "#14588C", color: "#fff", border: "none" }}>
                はい、開けます
              </button>
            </div>
          </div>
        </div>
      )}

      {showGatePin && <RewardsPinModal correctPin={profile.pin} onSuccess={handleGateSuccess} onCancel={handleGateCancel} message={gateTarget === "action" ? `${gateLabel}には、暗証番号を入力してください。` : undefined} />}
    </>
  );

  if (zukanPage) {
    return <ZukanPage gender={bookGender} hasDiet={hasDietSchedules} schedules={schedules} profile={profile} onClose={() => setZukanPage(false)} />;
  }

  if (testPage) {
    const doNames = [];
    schedules.forEach((s) => (s.doNames || []).forEach((n) => !doNames.includes(n) && doNames.push(n)));
    return (
      <>
        <TestRecordsPage
          profile={profile}
          studyLog={schedules.flatMap((s) => s.studyLog || [])}
          doNames={doNames}
          askParent={askParent}
          onSave={({ tests, testLinks }) => saveProfile({ ...profile, tests, testLinks })}
          onClose={() => setTestPage(false)}
        />
        {gateModalsJsx}
      </>
    );
  }

  if (breedPage) {
    return (
      <>
        <BreedPage
          masterCards={masterCards}
          partialCards={partialCards}
          onFinalize={(baseId, subId) => askParent("ファミリアを配合する", () => handleFinalizeBreed(baseId, subId))}
          onClose={() => setBreedPage(false)}
        />
        {gateModalsJsx}
      </>
    );
  }

  return (
    <div style={{ minHeight: "100vh", background: bg, fontFamily: "'Zen Maru Gothic', 'Hiragino Maru Gothic ProN', sans-serif", padding: "28px 16px" }}>
      <style>{`@import url('https://fonts.googleapis.com/css2?family=Kaisei+Decol:wght@700&family=Zen+Maru+Gothic:wght@500;700;900&display=swap');`}</style>
      <div style={{ maxWidth: 480, margin: "0 auto" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
          <a href={window.location.pathname} style={{ textDecoration: "none" }}>
            <span style={{ background: "rgba(11,61,98,0.85)", color: "#fff", borderRadius: 999, padding: "8px 14px", fontSize: 12.5, fontWeight: 700 }}>
              🏠 トップへ
            </span>
          </a>
          <button onClick={() => requestParentGate("editProfile")} style={iconBtnStyle}>
            ⚙️
          </button>
        </div>

        <div style={{ textAlign: "center", marginBottom: 18 }}>
          <div style={{ fontFamily: "'Kaisei Decol', serif", color: "#fff", fontSize: 28, textShadow: "0 2px 10px rgba(11,61,98,0.5)" }}>
            🌟 {profile.name || "スタンプ帳"} の スタンプ帳
          </div>
          {profile.birthdate && <div style={{ color: "#EAF7FB", fontSize: 13, marginTop: 2 }}>生年月日：{profile.birthdate}</div>}
        </div>

        {pendingSchedules.length > 0 && (
          <>
            <SectionTitle>✨ まだ押していないスタンプ／今日のスタンプ</SectionTitle>
            <div style={{ marginBottom: 18 }}>
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                {pendingSchedules.map((s) => (
                  <a key={s.id} href={`${window.location.pathname}?id=${s.id}`} style={{ textDecoration: "none" }}>
                    <div style={{ background: "#fff", borderRadius: 14, padding: "10px 14px", boxShadow: "0 4px 10px rgba(11,61,98,0.15)" }}>
                      <div style={{ fontWeight: 800, color: "#0B3D62", fontSize: 14, marginBottom: 6 }}>
                        {s.theme === "boy" ? "🐉" : s.theme === "diet" ? "🌿" : "🎀"} {s.title || "無題のスケジュール"}
                      </div>
                      <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                        {s.pendingToday.map((subj) => (
                          <span
                            key={subj.id}
                            style={{
                              padding: "4px 10px",
                              borderRadius: 999,
                              fontSize: 12.5,
                              fontWeight: 700,
                              border: `1.5px solid ${subj.color}`,
                              color: "#0B3D62",
                              background: subj.color + "18",
                            }}
                          >
                            {subj.name}
                          </span>
                        ))}
                      </div>
                    </div>
                  </a>
                ))}
              </div>
            </div>
          </>
        )}

        <SectionTitle>📅 つながっているスケジュール</SectionTitle>
        <div style={{ marginBottom: 18 }}>
          {activeSchedules.length === 0 ? (
            <div style={emptyCardStyle}>まだスケジュールがありません。下のボタンから作ってみましょう。</div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {(showAllSchedules ? activeSchedules : activeSchedules.slice(0, 5)).map((s) => (
                <div
                  key={s.id}
                  style={{ background: "#fff", borderRadius: 14, padding: "10px 14px", boxShadow: "0 4px 10px rgba(11,61,98,0.15)" }}
                >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10 }}>
                  <a
                    href={`${window.location.pathname}?id=${s.id}`}
                    style={{ textDecoration: "none", flex: 1, minWidth: 0, overflow: "hidden" }}
                  >
                    <span
                      style={{
                        fontWeight: 800,
                        color: "#0B3D62",
                        fontSize: 14.5,
                        display: "block",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {s.theme === "boy" ? "🐉" : s.theme === "diet" ? "🌿" : "🎀"} {s.title || "無題のスケジュール"}
                    </span>
                  </a>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
                    <span style={{ color: "#B5651D", fontWeight: 800, fontSize: 13.5 }}>⭐️ {s.stamps}</span>
                    <a href={`${window.location.pathname}?id=${s.id}&records=1`} style={{ textDecoration: "none" }}>
                      <span
                        style={{
                          display: "inline-block",
                          background: "#EAF4F9",
                          color: "#14588C",
                          fontWeight: 800,
                          fontSize: 12,
                          borderRadius: 10,
                          padding: "5px 10px",
                          whiteSpace: "nowrap",
                        }}
                      >
                        📋 記録
                      </span>
                    </a>
                  </div>
                </div>
                {s.theme === "diet" && (
                  // 大人用（ダイエット）は運動時間・走行距離・消費カロリーの合計をスケジュールごとに表示
                  <>
                  <div style={{ display: "flex", justifyContent: "flex-end", flexWrap: "wrap", gap: "2px 14px", marginTop: 6, paddingTop: 6, borderTop: "1px dashed #E3EEF3", fontSize: 13, fontWeight: 800, color: "#2C6E55" }}>
                    <span style={{ width: "100%", fontSize: 12, color: "#5d7d70" }}>💪 トレーニング</span>
                    <span>⏱ {formatMinutes(s.achvTotals.minutes)}</span>
                    {s.achvTotals.steps > 0 && <span>👟 {s.achvTotals.steps.toLocaleString()}歩</span>}
                    {s.achvTotals.km > 0 && <span>🏃 {Math.round(s.achvTotals.km * 10) / 10}km</span>}
                    <span>🔥 {s.achvTotals.kcal.toLocaleString()}kcal</span>
                  </div>
                  {s.life && s.life.any && (
                    <div style={{ display: "flex", justifyContent: "flex-end", flexWrap: "wrap", gap: "2px 14px", marginTop: 4, fontSize: 13, fontWeight: 800, color: "#4a6c85" }}>
                      <span style={{ width: "100%", fontSize: 12, color: "#7c98aa" }}>🏠 日常生活</span>
                      {s.life.steps > 0 && <span>👟 {s.life.steps.toLocaleString()}歩</span>}
                      <span>🔥 {s.life.kcal.toLocaleString()}kcal</span>
                    </div>
                  )}
                  </>
                )}
                </div>
              ))}
              {!showAllSchedules && activeSchedules.length > 5 && (
                <button
                  onClick={() => setShowAllSchedules(true)}
                  style={{
                    border: "none",
                    background: "#EAF4F9",
                    color: "#14588C",
                    fontWeight: 800,
                    fontSize: 13.5,
                    borderRadius: 12,
                    padding: "10px 0",
                    cursor: "pointer",
                    fontFamily: "inherit",
                  }}
                >
                  すべて見る（{activeSchedules.length}件）
                </button>
              )}
            </div>
          )}
        </div>

        <div style={{ background: "#fff", borderRadius: 22, padding: "22px 20px", textAlign: "center", boxShadow: "0 16px 34px rgba(11,61,98,0.3)", marginBottom: 16, position: "relative" }}>
          <button
            onClick={() => setShowHistory(true)}
            style={{
              position: "absolute",
              top: 16,
              right: 16,
              border: "none",
              background: "#EAF4F9",
              color: "#14588C",
              fontWeight: 800,
              fontSize: 12,
              borderRadius: 999,
              padding: "7px 12px",
              cursor: "pointer",
              fontFamily: "inherit",
            }}
          >
            📖 交換履歴
          </button>
          <div style={{ fontSize: 14, color: "#7c98aa", fontWeight: 700 }}>今もっているスタンプ</div>
          <div style={{ fontSize: 48, fontWeight: 900, color: "#0B3D62", fontFamily: "'Kaisei Decol', serif" }}>⭐️ {available}</div>
          <div style={{ fontSize: 12.5, color: "#a8bcc9" }}>
            これまでに獲得 {totalEarned} － 交換した分 {totalSpent}
          </div>

        </div>

        {bookGender !== "diet" && (
          <>
            <SectionTitle>📈 テストの記録</SectionTitle>
            {(() => {
              const ts = [...(profile.tests || [])].sort((a, b) => (a.date < b.date ? -1 : 1));
              const last = ts[ts.length - 1];
              const prev = ts[ts.length - 2];
              const d = last && prev && last.totalDev != null && prev.totalDev != null ? last.totalDev - prev.totalDev : null;
              return last ? (
                <div style={{ fontSize: 13, color: "#EAF7FB", marginBottom: 8 }}>
                  最新：{last.name || last.date.replace(/-/g, "/")}　総合偏差値 <b style={{ color: "#fff" }}>{last.totalDev != null ? Number(last.totalDev).toFixed(1) : "—"}</b>
                  {d !== null && <b style={{ color: d >= 0 ? "#9FF0BE" : "#FFC59E" }}>{` ${d >= 0 ? "▲" : "▼"}${Math.abs(d).toFixed(1)}`}</b>}
                </div>
              ) : null;
            })()}
            <button
              onClick={() => setTestPage(true)}
              style={{ width: "100%", padding: "12px 0", borderRadius: 14, border: "none", background: "linear-gradient(135deg,#F6B94A,#E0763A)", color: "#fff", fontWeight: 800, fontSize: 14.5, cursor: "pointer", fontFamily: "inherit", marginBottom: 22 }}
            >
              📈 テストの記録とグラフを見る
            </button>
          </>
        )}

        <SectionTitle>🎁 景品と交換</SectionTitle>
        <div style={{ marginBottom: 8 }}>
          {(profile.rewards || []).length === 0 ? (
            <div style={emptyCardStyle}>まだ景品が登録されていません。⚙️の「景品を編集する」から追加できます。</div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              {(profile.rewards || []).map((r) => {
                const can = available >= r.cost;
                return (
                  <div key={r.id} style={{ background: "#fff", borderRadius: 16, padding: "12px 16px", display: "flex", alignItems: "center", justifyContent: "space-between", boxShadow: "0 6px 14px rgba(11,61,98,0.2)" }}>
                    <div>
                      <div style={{ fontWeight: 900, color: "#0B3D62", fontSize: 16 }}>{r.name}</div>
                      <div style={{ fontSize: 13, color: "#7c98aa", fontWeight: 700 }}>⭐️ {r.cost}個</div>
                    </div>
                    <button
                      onClick={() => setRedeemTarget(r)}
                      disabled={!can}
                      style={{
                        border: "none",
                        borderRadius: 999,
                        padding: "9px 16px",
                        fontWeight: 900,
                        fontSize: 13.5,
                        cursor: can ? "pointer" : "default",
                        background: can ? "linear-gradient(135deg,#FFB6C9,#F4C95D)" : "#e5edf1",
                        color: can ? "#fff" : "#aab8c0",
                        fontFamily: "inherit",
                      }}
                    >
                      交換する
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
        <div style={{ marginBottom: 22 }}>
          <button onClick={() => requestParentGate("rewards")} style={linkBtnStyle}>
            ✏️ 景品を編集する（保護者のみ）
          </button>
        </div>

        <SectionTitle>🎴 集めたファミリアカード</SectionTitle>
        <div style={{ fontSize: 11.5, color: "#7c98aa", marginBottom: 8 }}>
          ステータスに割り振れる★：残り {starsForStats} 個（景品と交換できる★とは別に減ります）
        </div>
        <button
          onClick={() => setZukanPage(true)}
          style={{ width: "100%", padding: "12px 0", borderRadius: 14, border: "none", background: "linear-gradient(135deg,#5EB3E8,#14588C)", color: "#fff", fontWeight: 800, fontSize: 14.5, cursor: "pointer", fontFamily: "inherit", marginBottom: 10 }}
        >
          📚 ファミリアずかんを見る
        </button>
        {allCards.length > 0 && (
          <div style={{ display: "flex", gap: 6, marginBottom: 10 }}>
            {[
              ["species", "種族順"],
              ["stage", "成長順"],
              ["lv", "LV順"],
            ].map(([mode, label]) => (
              <button
                key={mode}
                onClick={() => setCardSortMode(mode)}
                style={{
                  flex: 1,
                  border: "none",
                  borderRadius: 10,
                  padding: "8px 0",
                  fontWeight: 800,
                  fontSize: 12.5,
                  fontFamily: "inherit",
                  cursor: "pointer",
                  background: cardSortMode === mode ? "#14588C" : "#EAF4F9",
                  color: cardSortMode === mode ? "#fff" : "#14588C",
                }}
              >
                {label}
              </button>
            ))}
          </div>
        )}
        <div style={{ marginBottom: 6 }}>
          {allCards.length === 0 ? (
            <div style={emptyCardStyle}>まだファミリアカードがありません。スケジュールを最後まで達成するとファミリアカードがもらえます。</div>
          ) : (
            <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 20 }}>
              {allCards.map((c) => (
                <CardTile key={c.id} card={c} onOpen={() => setOpenCardId(c.id)} />
              ))}
            </div>
          )}
        </div>
        {masterCards.length >= 1 && masterCards.length + partialCards.length >= 2 && (
          <button
            onClick={() => setBreedPage(true)}
            style={{
              width: "100%",
              padding: "12px 0",
              borderRadius: 14,
              border: "none",
              background: "linear-gradient(135deg,#B48CE0,#5A3FA0)",
              color: "#fff",
              fontWeight: 800,
              fontSize: 14.5,
              cursor: "pointer",
              fontFamily: "inherit",
              marginBottom: 18,
            }}
          >
            ⚗️ 配合する
          </button>
        )}

        <SectionTitle>✅ 完了したスケジュール</SectionTitle>
        <div style={{ marginBottom: 18 }}>
          {completedSchedules.length === 0 ? (
            <div style={emptyCardStyle}>まだ完了したスケジュールはありません。</div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {(showAllCompleted ? completedSchedules : completedSchedules.slice(0, 5)).map((s) => {
                const t = s.achvTotals;
                const achvParts = [];
                if (t.minutes > 0) achvParts.push(`⏱${formatMinutes(t.minutes)}`);
                if (t.pages > 0) achvParts.push(`📖${t.pages}ページ`);
                if (t.problems > 0) achvParts.push(`✏️${t.problems}問`);
                if (t.km > 0) achvParts.push(`🏃${Math.round(t.km * 10) / 10}km`);
                achvParts.push(...customTotalsText(t));
                if (t.steps > 0) achvParts.push(`👟${t.steps.toLocaleString()}歩`);
                if (t.kcal > 0) achvParts.push(`🔥${t.kcal.toLocaleString()}kcal`);
                if (s.life && s.life.any)
                  achvParts.push(
                    `🏠日常 ${[s.life.steps > 0 ? s.life.steps.toLocaleString() + "歩" : "", s.life.kcal > 0 ? s.life.kcal.toLocaleString() + "kcal" : ""].filter(Boolean).join(" ")}`
                  );
                return (
                  <div
                    key={s.id}
                    style={{ background: "#fff", borderRadius: 14, padding: "10px 14px", boxShadow: "0 4px 10px rgba(11,61,98,0.15)" }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                    <a href={`${window.location.pathname}?id=${s.id}`} style={{ textDecoration: "none", flex: 1, minWidth: 0 }}>
                      <div style={{ fontWeight: 800, color: "#0B3D62", fontSize: 14, marginBottom: 4 }}>
                        🏆 {s.title || "無題のスケジュール"}
                      </div>
                      {s.startDate && s.endDate && (
                        <div style={{ fontSize: 12.5, color: "#4a6c85", fontWeight: 800, marginBottom: 3 }}>📅 {periodText(s.startDate, s.endDate)}</div>
                      )}
                      <div style={{ fontSize: 12.5, color: "#7c98aa", fontWeight: 700 }}>
                        ⭐ 獲得スタンプ {s.stamps}個
                        {`　🎯 達成率 ${s.currentPct}%`}
                        {achvParts.length > 0 ? `　${achvParts.join(" ")}` : ""}
                      </div>
                    </a>
                    <a href={`${window.location.pathname}?id=${s.id}&records=1`} style={{ textDecoration: "none", flexShrink: 0 }}>
                      <span
                        style={{
                          display: "inline-block",
                          background: "#EAF4F9",
                          color: "#14588C",
                          fontWeight: 800,
                          fontSize: 12,
                          borderRadius: 10,
                          padding: "5px 10px",
                          whiteSpace: "nowrap",
                        }}
                      >
                        📋 記録
                      </span>
                    </a>
                    </div>
                    {s.goalReached && s.reward && (() => {
                      const red = redemptionForSchedule(s.id);
                      return (
                        <div style={{ marginTop: 8, paddingTop: 8, borderTop: "1px dashed #E3EEF3", display: "flex", alignItems: "center", gap: 10 }}>
                          <div style={{ flex: 1, minWidth: 0, fontSize: 13, color: "#B5651D", fontWeight: 800, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            🎁 ご褒美：{s.reward}
                          </div>
                          {!red ? (
                            <button
                              onClick={() => setRewardClaimTarget(s)}
                              style={{ border: "none", borderRadius: 999, padding: "7px 14px", fontWeight: 900, fontSize: 12.5, cursor: "pointer", background: "linear-gradient(135deg,#FFB6C9,#F4C95D)", color: "#fff", fontFamily: "inherit", flexShrink: 0 }}
                            >
                              交換する
                            </button>
                          ) : red.acknowledgedAt ? (
                            <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                              <span style={{ fontSize: 12, fontWeight: 800, color: "#2E7D4F" }}>✅ 受け取りずみ</span>
                              <div style={{ width: 30, height: 30, borderRadius: "50%", background: "#E0526B", color: "#fff", fontWeight: 900, fontSize: 11, display: "flex", alignItems: "center", justifyContent: "center", transform: "rotate(-12deg)", boxShadow: "0 2px 6px rgba(224,82,107,0.45)" }}>印</div>
                            </div>
                          ) : (
                            <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                              <span style={{ fontSize: 12, fontWeight: 800, color: "#8B5E34" }}>交換ずみ・受領印を</span>
                              <button
                                onClick={() => requestParentGate("ackRedemption", red.id)}
                                aria-label="受領印を押す"
                                style={{ width: 32, height: 32, borderRadius: "50%", border: "2px dashed #C7D6DE", background: "#fff", color: "#B7C4CC", fontWeight: 900, fontSize: 12, cursor: "pointer", fontFamily: "inherit", padding: 0 }}
                              >
                                印
                              </button>
                            </div>
                          )}
                        </div>
                      );
                    })()}
                  </div>
                );
              })}
              {!showAllCompleted && completedSchedules.length > 5 && (
                <button
                  onClick={() => setShowAllCompleted(true)}
                  style={{
                    border: "none",
                    background: "#EAF4F9",
                    color: "#14588C",
                    fontWeight: 800,
                    fontSize: 13.5,
                    borderRadius: 12,
                    padding: "10px 0",
                    cursor: "pointer",
                    fontFamily: "inherit",
                  }}
                >
                  すべて見る（{completedSchedules.length}件）
                </button>
              )}
            </div>
          )}
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 10, marginBottom: 22 }}>

          {bookGender !== "boy" && (
            <button onClick={() => requestParentGate("createSchedule", "girl")} style={{ ...actionBtnStyle, background: "linear-gradient(135deg,#FFB6C9,#F4C95D)" }}>
              🎀 新しいスケジュールを作る{bookGender === "diet" ? "（女の子デザイン）" : bookGender ? "" : "（女の子用）"}
            </button>
          )}
          {bookGender !== "girl" && (
            <button onClick={() => requestParentGate("createSchedule", "boy")} style={{ ...actionBtnStyle, background: "linear-gradient(135deg,#8B5E34,#C89B3C)" }}>
              🐉 新しいスケジュールを作る{bookGender === "diet" ? "（男の子デザイン）" : bookGender ? "" : "（男の子用）"}
            </button>
          )}
          {/* 大人用（ダイエット）はどのスタンプ帳にも作れる。ためたスターやファミリアはそのまま */}
          {true && (
            <button onClick={() => requestParentGate("createSchedule", "diet")} style={{ ...actionBtnStyle, background: "linear-gradient(135deg,#4FA283,#A9DEC4)" }}>
              🌿 新しいスケジュールを作る{bookGender === "diet" ? "" : "（大人用）"}
            </button>
          )}
        </div>

        {(profile.redemptions || []).length > 0 && (
          <>
            <SectionTitle>📖 交換した記録</SectionTitle>
            <div style={{ marginBottom: 20 }}>
              <div style={emptyCardStyle}>
                「📖 交換履歴を見る」から、日付・★の数・受領印つきの一覧を確認できます。
              </div>
            </div>
          </>
        )}
      </div>

      {rewardClaimTarget && (
        <div style={overlayStyle}>
          <div style={modalCardStyle}>
            <h3 style={{ margin: "0 0 10px", fontSize: 20, color: "#0B3D62" }}>ご褒美と交換する？</h3>
            <p style={{ fontSize: 13, color: "#7c98aa", marginBottom: 6 }}>「{rewardClaimTarget.title || "無題のスケジュール"}」を達成したご褒美</p>
            <p style={{ fontSize: 17, color: "#B5651D", marginBottom: 6 }}>
              <strong>🎁 {rewardClaimTarget.reward}</strong>
            </p>
            <p style={{ fontSize: 13.5, color: "#7c98aa", marginBottom: 20 }}>※ ★は減りません</p>
            <div style={{ display: "flex", gap: 10 }}>
              <button onClick={() => setRewardClaimTarget(null)} style={{ ...modalBtnStyle, background: "#fff", color: "#5a7d94", border: "2px solid #d7ecf3" }}>
                やめる
              </button>
              <button onClick={() => askParent("ご褒美と交換する", () => handleClaimScheduleReward(rewardClaimTarget))} style={{ ...modalBtnStyle, background: "#14588C", color: "#fff", border: "none" }}>
                交換する
              </button>
            </div>
          </div>
        </div>
      )}

      {redeemTarget && (
        <div style={overlayStyle}>
          <div style={modalCardStyle}>
            <h3 style={{ margin: "0 0 10px", fontSize: 20, color: "#0B3D62" }}>これと交換する？</h3>
            <p style={{ fontSize: 16, color: "#4a6c85", marginBottom: 6 }}>
              <strong>{redeemTarget.name}</strong>
            </p>
            <p style={{ fontSize: 14, color: "#7c98aa", marginBottom: 20 }}>
              ⭐️{redeemTarget.cost}個 使います（残り {available - redeemTarget.cost} 個になります）
            </p>
            <div style={{ display: "flex", gap: 10 }}>
              <button onClick={() => setRedeemTarget(null)} style={{ ...modalBtnStyle, background: "#fff", color: "#5a7d94", border: "2px solid #d7ecf3" }}>
                やめる
              </button>
              <button onClick={() => askParent("景品と交換する", () => handleRedeem(redeemTarget))} style={{ ...modalBtnStyle, background: "#14588C", color: "#fff", border: "none" }}>
                交換する
              </button>
            </div>
          </div>
        </div>
      )}

      {showHistory && (
        <div style={overlayStyle}>
          <div style={{ ...modalCardStyle, maxWidth: 520, maxHeight: "82vh", overflowY: "auto", padding: "22px 20px", textAlign: "left" }}>
            <h3 style={{ margin: "0 0 14px", fontSize: 19, color: "#0B3D62" }}>📖 交換履歴</h3>

            <div style={{ background: "#EFF5F8", borderRadius: 12, overflow: "hidden", marginBottom: 20 }}>
              <div style={{ background: "#E0EBF0", padding: "8px 14px", fontWeight: 800, fontSize: 13, color: "#3E5C6E" }}>
                所持スタンプ
              </div>
              <div style={{ padding: "14px 14px 16px", display: "flex", gap: 24 }}>
                <div>
                  <div style={{ fontSize: 11.5, color: "#7c98aa", marginBottom: 4 }}>今もっている★</div>
                  <div style={{ fontSize: 26, fontWeight: 900, color: "#0B3D62" }}>
                    {available}
                    <span style={{ fontSize: 13, fontWeight: 700, marginLeft: 2 }}>個</span>
                  </div>
                </div>
                <div>
                  <div style={{ fontSize: 11.5, color: "#7c98aa", marginBottom: 4 }}>これまでに獲得</div>
                  <div style={{ fontSize: 18, fontWeight: 800, color: "#3E5C6E" }}>{totalEarned}個</div>
                </div>
                <div>
                  <div style={{ fontSize: 11.5, color: "#7c98aa", marginBottom: 4 }}>交換した分</div>
                  <div style={{ fontSize: 18, fontWeight: 800, color: "#3E5C6E" }}>{totalSpent}個</div>
                </div>
              </div>
            </div>

            {(profile.redemptions || []).length === 0 ? (
              <div style={{ ...emptyCardStyle, textAlign: "center" }}>まだ交換した記録はありません。</div>
            ) : (
              <div style={{ border: "1px solid #E0EAEF", borderRadius: 10, overflow: "hidden" }}>
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "1fr 48px 60px 60px",
                    gap: 8,
                    background: "#F5F9FB",
                    padding: "9px 12px",
                    fontSize: 11.5,
                    fontWeight: 800,
                    color: "#5a7d94",
                    borderBottom: "1px solid #E0EAEF",
                  }}
                >
                  <div>交換日／内容</div>
                  <div style={{ textAlign: "center" }}>受領印</div>
                  <div style={{ textAlign: "right" }}>★数</div>
                  <div style={{ textAlign: "right" }}>交換後</div>
                </div>
                {[...(profile.redemptions || [])].reverse().map((r, i, arr) => {
                  const acknowledged = !!r.acknowledgedAt;
                  return (
                    <div
                      key={r.id}
                      style={{
                        padding: "12px 12px",
                        borderBottom: i < arr.length - 1 ? "1px solid #EEF3F5" : "none",
                        background: "#fff",
                      }}
                    >
                      <div style={{ display: "grid", gridTemplateColumns: "1fr 48px 60px 60px", gap: 8, alignItems: "center" }}>
                        <div>
                          <div style={{ fontSize: 12, color: "#8fa6b6", marginBottom: 2 }}>{formatRedemptionDate(r.date)}</div>
                          <div style={{ fontWeight: 800, color: "#0B3D62", fontSize: 14.5 }}>🎁 {r.rewardName}</div>
                          {r.kind === "scheduleReward" && r.scheduleTitle && (
                            <div style={{ fontSize: 11.5, color: "#8fa6b6", marginTop: 1 }}>「{r.scheduleTitle}」達成のご褒美</div>
                          )}
                        </div>

                        <button
                          onClick={() => {
                            if (!acknowledged) requestParentGate("ackRedemption", r.id);
                          }}
                          disabled={acknowledged}
                          style={{
                            justifySelf: "center",
                            width: 42,
                            height: 42,
                            borderRadius: "50%",
                            border: acknowledged ? "none" : "2px dashed #C7D6DE",
                            background: acknowledged ? "#E0526B" : "#fff",
                            color: acknowledged ? "#fff" : "#B7C4CC",
                            fontWeight: 900,
                            fontSize: 13,
                            fontFamily: "inherit",
                            cursor: acknowledged ? "default" : "pointer",
                            transform: acknowledged ? "rotate(-12deg)" : "none",
                            boxShadow: acknowledged ? "0 3px 8px rgba(224,82,107,0.45)" : "none",
                            flexShrink: 0,
                          }}
                          aria-label={acknowledged ? "受け取り確認ずみ" : "受領印を押す"}
                        >
                          印
                        </button>

                        <div style={{ textAlign: "right", fontWeight: 800, color: "#E0526B", fontSize: 14, whiteSpace: "nowrap" }}>
                          {r.kind === "scheduleReward" ? <span style={{ color: "#B5651D", fontSize: 12.5 }}>ご褒美</span> : `-⭐️${r.cost}`}
                        </div>
                        <div style={{ textAlign: "right", fontSize: 12.5, color: "#7c98aa", whiteSpace: "nowrap" }}>
                          {typeof r.balanceAfter === "number" ? `⭐️${r.balanceAfter}` : "－"}
                        </div>
                      </div>

                      <div style={{ marginTop: 8 }}>
                        {acknowledged ? (
                          <span style={{ display: "inline-flex", alignItems: "center", gap: 5, color: "#2E7D4F", fontSize: 12.5, fontWeight: 800 }}>
                            ✅ 受け取り確認ずみ・{formatRedemptionDate(r.acknowledgedAt.slice(0, 10))}
                          </span>
                        ) : (
                          <button
                            onClick={() => requestParentGate("cancelRedemption", r.id)}
                            style={{
                              border: "none",
                              background: "none",
                              color: "#B14A5A",
                              fontSize: 12,
                              fontWeight: 800,
                              cursor: "pointer",
                              fontFamily: "inherit",
                              padding: 0,
                              textDecoration: "underline",
                            }}
                          >
                            🗑 取り消す
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            <button onClick={() => setShowHistory(false)} style={{ ...modalBtnStyle, background: "#14588C", color: "#fff", border: "none", marginTop: 20 }}>
              閉じる
            </button>
          </div>
        </div>
      )}

      {redeemedInfo && (
        <div style={overlayStyle}>
          <div style={{ ...modalCardStyle, textAlign: "center" }}>
            <div style={{ fontSize: 40, marginBottom: 6 }}>🎉</div>
            <h3 style={{ margin: "0 0 10px", fontSize: 20, color: "#0B3D62" }}>交換しました！</h3>
            <p style={{ fontSize: 16, color: "#4a6c85", marginBottom: 6 }}>
              <strong>{redeemedInfo.name}</strong>
            </p>
            <p style={{ fontSize: 14, color: "#7c98aa", marginBottom: 22 }}>
              {redeemedInfo.isScheduleReward
                ? "ご褒美と交換しました（★は減りません）。景品を受け取ったら受領印を押してね。"
                : `⭐️${redeemedInfo.cost}個 使いました（残り ${redeemedInfo.balanceAfter} 個）`}
            </p>
            <button onClick={() => setRedeemedInfo(null)} style={{ ...modalBtnStyle, background: "#14588C", color: "#fff", border: "none" }}>
              とじる
            </button>
          </div>
        </div>
      )}

      {gateModalsJsx}

      {openCardId &&
        (() => {
          const card = allCards.find((c) => c.id === openCardId);
          if (!card) return null;
          const idx = allCards.findIndex((c) => c.id === openCardId);
          return (
            <CardDetailModal
              key={card.id}
              card={card}
              onClose={() => setOpenCardId(null)}
              onPrev={allCards.length > 1 ? () => setOpenCardId(allCards[(idx - 1 + allCards.length) % allCards.length].id) : null}
              onNext={allCards.length > 1 ? () => setOpenCardId(allCards[(idx + 1) % allCards.length].id) : null}
              starsForStats={starsForStats}
              onAllocate={(cardId, deltas) => askParent("ステータスに★を割り振る", () => handleAllocateStats(cardId, deltas))}
            />
          );
        })()}
    </div>
  );
}

function RewardsPinModal({ correctPin, onSuccess, onCancel, message }) {
  const [value, setValue] = useState("");
  const [wrong, setWrong] = useState(false);
  const [failCount, setFailCount] = useState(0);
  const [showHint, setShowHint] = useState(false);

  function submit() {
    if (value === correctPin || value === MASTER_PIN) {
      onSuccess();
    } else {
      setWrong(true);
      setValue("");
      setFailCount((n) => {
        const next = n + 1;
        if (next >= 3) setShowHint(true);
        return next;
      });
    }
  }

  return (
    <div style={{ ...overlayStyle, zIndex: 3000 }}>
      <div style={modalCardStyle}>
        <h3 style={{ margin: "0 0 10px", fontSize: 20, color: "#0B3D62" }}>保護者の方へ</h3>
        <p style={{ fontSize: 15, color: "#4a6c85", lineHeight: 1.6, marginBottom: 14 }}>
          {message || "景品リストを編集するには、暗証番号を入力してください。"}
        </p>
        <input
          type="password"
          inputMode="numeric"
          autoFocus
          value={value}
          onChange={(e) => {
            setValue(e.target.value.replace(/[^0-9]/g, "").slice(0, 6));
            setWrong(false);
          }}
          onKeyDown={(e) => e.key === "Enter" && submit()}
          placeholder="••••"
          style={{
            width: "100%",
            padding: "12px 14px",
            borderRadius: 12,
            border: wrong ? "2px solid #E0526B" : "2px solid #BFE3F0",
            fontSize: 20,
            textAlign: "center",
            letterSpacing: 6,
            fontFamily: "inherit",
            marginBottom: wrong ? 8 : 18,
            boxSizing: "border-box",
          }}
        />
        {wrong && <p style={{ color: "#E0526B", fontSize: 13, marginTop: 0, marginBottom: 14 }}>暗証番号がちがいます</p>}
        <div style={{ display: "flex", gap: 10 }}>
          <button onClick={onCancel} style={{ ...modalBtnStyle, background: "#fff", color: "#5a7d94", border: "2px solid #d7ecf3" }}>
            やめる
          </button>
          <button onClick={submit} style={{ ...modalBtnStyle, background: "#14588C", color: "#fff", border: "none" }}>
            開ける
          </button>
        </div>
      </div>
      {showHint && (
        <div style={overlayStyle} onClick={() => setShowHint(false)}>
          <div style={modalCardStyle} onClick={(e) => e.stopPropagation()}>
            <h3 style={{ margin: "0 0 10px", fontSize: 20, color: "#0B3D62" }}>💡 ヒント</h3>
            <p style={{ fontSize: 15, color: "#4a6c85", lineHeight: 1.6, marginBottom: 18 }}>
              部長が部下が一仕事した時にかける言葉を思い出して……
            </p>
            <button onClick={() => setShowHint(false)} style={{ ...modalBtnStyle, background: "#14588C", color: "#fff", border: "none" }}>
              とじる
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function SectionTitle({ children }) {
  return <div style={{ color: "#fff", fontWeight: 900, fontSize: 15, marginBottom: 8, textShadow: "0 1px 4px rgba(0,0,0,0.3)" }}>{children}</div>;
}

// One card in the "🎴 集めたカード" grid — either an originally-awarded
// card (has art) or a 配合 (bred) card (stats only, no unique art since
// there's no dedicated hybrid illustration). Tappable to select for
// breeding; shows a highlighted ring + order badge while selected.
function CardTile({ card, selected, roleLabel, onOpen }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", alignItems: "center" }}>
      <div
        onClick={onOpen}
        style={{
          width: "100%",
          position: "relative",
          cursor: "pointer",
        }}
      >
        {/* Percentage top-padding forces a true 1:1 box in every browser
            (including WebViews that don't honor CSS aspect-ratio),
            regardless of the source art's own proportions. */}
        <div style={{ paddingTop: "100%" }} />
        <div
          style={{
            position: "absolute",
            inset: 0,
            borderRadius: 12,
            background: card.variant ? card.variant.cardBg : "linear-gradient(135deg,#D6C4F0,#5A3FA0)",
            boxShadow: selected
              ? "0 0 0 3px #FFE27A, 0 4px 10px rgba(11,61,98,0.35)"
              : card.grandMaster
              ? "0 0 0 2px #E8B931, 0 4px 10px rgba(11,61,98,0.25), inset 0 0 0 2px rgba(255,255,255,0.6)"
              : "0 4px 10px rgba(11,61,98,0.25), inset 0 0 0 2px rgba(255,255,255,0.6)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: 6,
            boxSizing: "border-box",
            opacity: card.source === "growing" ? 0.9 : 1,
          }}
        >
          {card.imgSrc ? (
            <img
              src={card.imgSrc}
              alt={card.label}
              style={{
                width: "100%",
                height: "100%",
                objectFit: "contain",
                filter: card.variant.filter === "none" ? "none" : card.variant.filter,
              }}
            />
          ) : (
            <span style={{ fontSize: 30 }}>⚗️</span>
          )}
          {roleLabel && (
            <span
              style={{
                position: "absolute",
                top: 3,
                left: 3,
                right: 3,
                textAlign: "center",
                background: roleLabel === "ベース" ? "#FFE27A" : "#9FD8EE",
                color: "#5C3A21",
                fontSize: 9.5,
                fontWeight: 900,
                borderRadius: 999,
                padding: "1px 4px",
              }}
            >
              {roleLabel}
            </span>
          )}
          <span
            style={{
              position: "absolute",
              bottom: 3,
              left: 3,
              background: card.source === "growing" ? "rgba(11,61,98,0.75)" : "#FFE27A",
              color: card.source === "growing" ? "#fff" : "#5C3A21",
              fontSize: 9,
              fontWeight: 900,
              borderRadius: 999,
              padding: "1px 5px",
            }}
          >
            Lv.{card.lv}
          </span>
        </div>
      </div>
      <div
        onClick={onOpen}
        style={{ fontSize: 10.5, fontWeight: 800, color: "#fff", textShadow: "0 1px 3px rgba(0,0,0,0.4)", marginTop: 4, textAlign: "center", cursor: "pointer", lineHeight: 1.3 }}
      >
        {card.label}
      </div>
      {(card.grandMaster || card.isMaster) && (
        <div
          onClick={onOpen}
          style={{
            marginTop: 3,
            maxWidth: "100%",
            textAlign: "center",
            fontSize: 8.5,
            fontWeight: 900,
            lineHeight: 1.2,
            borderRadius: card.grandMaster ? 8 : 999,
            padding: card.grandMaster ? "2px 7px" : "1px 6px",
            whiteSpace: "nowrap",
            cursor: "pointer",
            ...(card.grandMaster
              ? { background: "linear-gradient(135deg,#FFE27A,#E8B931)", color: "#5A3FA0" }
              : { background: "#D7EEF7", color: "#0B3D62" }),
          }}
        >
          {card.grandMaster ? (
            <>
              👑グランド
              <br />
              マスター
            </>
          ) : (
            "⭐ マスター"
          )}
        </div>
      )}
    </div>
  );
}

// The card's full detail view — opened by tapping a card in the grid.
// Shows the growth line (small thumbnails, only once it's actually
// evolved past the egg), the Level and 6 stats (read-only — both are
// derived automatically from progress/Level, no manual editing), and
// which schedule earned it.
function CardDetailModal({ card, onClose, onPrev, onNext, starsForStats, onAllocate }) {
  const [previewStage, setPreviewStage] = useState(null); // stage index shown in the hero box, or null = current stage
  const [previewRecipe, setPreviewRecipe] = useState(null); // "base" | "sub" | null — which 配合の記録 tile (if any) is previewed
  const [zoomed, setZoomed] = useState(false); // true = hero image shown fullscreen
  useEffect(() => {
    setZoomed(false);
  }, [card.id]);
  const [allocating, setAllocating] = useState(false); // editing pending stat deltas
  const [pending, setPending] = useState({}); // { statKey: delta } — not yet saved
  const [confirming, setConfirming] = useState(false); // showing the final "これで良いですか？" check
  const isSchedule = card.source === "schedule";
  const isGrowing = card.source === "growing";
  const currentStageIdx = isGrowing && card.variant ? stageIndex(card.variant.species, card.currentPct) : null;
  const lastStageIdx = card.variant ? stageCount(card.variant.species) - 1 : null;
  const defaultHeroSrc = card.imgSrc || (isSchedule && card.variant ? stageImageAt(card.variant.species, lastStageIdx) : null);

  // The growth row shows this card's own stages, then — for each 配合
  // material that was absorbed into it — that material's own full stage
  // history too. The グランドマスター result itself isn't in this row; it
  // has its own recipe row below (ベース＋サブ＝結果). A still-unhatched egg
  // (stage 0) shows nothing here, to avoid spoiling which species it'll
  // become.
  const baseCount = card.variant && !(isGrowing && currentStageIdx === 0) ? (isGrowing ? currentStageIdx : lastStageIdx) + 1 : 0;
  const historyThumbs = [];
  for (let i = 0; i < baseCount; i++) {
    historyThumbs.push({
      src: stageImageAt(card.variant.species, i),
      filter: card.variant.filter,
      cardBg: card.variant.cardBg,
      variantName: card.variant.name,
      stageText: stageLabel(i),
    });
  }
  (card.combinedFrom || []).forEach((cf) => {
    if (!cf.variant) return;
    const n = (cf.stageIdx != null ? cf.stageIdx : stageCount(cf.variant.species) - 1) + 1;
    for (let i = 0; i < n; i++) {
      historyThumbs.push({
        src: stageImageAt(cf.variant.species, i),
        filter: cf.variant.filter,
        cardBg: cf.variant.cardBg,
        variantName: cf.variant.name,
        stageText: stageLabel(i),
      });
    }
  });
  const showEvolutionRow = historyThumbs.length > 0;
  // The slot that actually represents "now" among the plain growth stages
  // — this card's own last stage. For a グランドマスター card, none of
  // these represents "now" (that's the fusion result, shown separately),
  // so nothing here gets the "current" ring.
  const trueCurrentIdx = card.grandMaster ? null : baseCount > 0 ? baseCount - 1 : null;

  // 配合の記録：ベース＋サブ＝グランドマスター結果. Finds which absorbed
  // material's species, combined with this card's own original species,
  // actually produced the current fusion name (a card can absorb several
  // materials over time, but only one combo sets the name).
  const triggeringEntry =
    card.grandMaster && card.variant
      ? (card.combinedFrom || []).find((cf) => {
          if (!cf.variant) return false;
          const combo = getGrandMasterCombo(card.variant.species, cf.variant.species);
          return combo && combo.name === card.label;
        })
      : null;

  // Tapping a growth-stage thumbnail OR a 配合の記録 tile swaps the hero
  // preview, right in place — no separate overlay popup. Only one of the
  // two preview mechanisms is active at a time.
  const nowStageText = card.grandMaster ? "グランドマスター" : trueCurrentIdx !== null ? stageLabel(trueCurrentIdx) : "";
  const previewedThumb = previewStage !== null ? historyThumbs[previewStage] : null;
  let heroSrc = defaultHeroSrc;
  let heroFilter = card.grandMaster ? "none" : card.variant ? card.variant.filter : "none";
  let bubbleText = card.variant && nowStageText ? `${card.variant.name}（${nowStageText}）` : "";
  if (previewRecipe === "base" && card.variant) {
    heroSrc = stageImageAt(card.variant.species, lastStageIdx);
    heroFilter = card.variant.filter;
    bubbleText = `${card.variant.name}（${stageLabel(lastStageIdx)}）`;
  } else if (previewRecipe === "sub" && triggeringEntry) {
    const subLastIdx = stageCount(triggeringEntry.variant.species) - 1;
    heroSrc = stageImageAt(triggeringEntry.variant.species, subLastIdx);
    heroFilter = triggeringEntry.variant.filter;
    bubbleText = `${triggeringEntry.variant.name}（${stageLabel(subLastIdx)}）`;
  } else if (previewedThumb) {
    heroSrc = previewedThumb.src;
    heroFilter = previewedThumb.filter;
    bubbleText = `${previewedThumb.variantName}（${previewedThumb.stageText}）`;
  }

  const pendingTotal = STAT_KEYS.reduce((sum, k) => sum + (pending[k] || 0), 0);
  const remainingPool = starsForStats - pendingTotal;
  const overCapStats = STAT_KEYS.filter((k) => card.stats[k] + (pending[k] || 0) > capOf(k));
  const overPool = pendingTotal > starsForStats;
  const canConfirm = pendingTotal > 0 && !overPool && overCapStats.length === 0;

  function capOf(k) {
    return k === "hp" || k === "mp" ? STAT_MAX.hp : STAT_MAX.power;
  }
  function bump(k, delta) {
    setPending((prev) => {
      const next = (prev[k] || 0) + delta;
      const displayed = card.stats[k] + next;
      if (delta > 0 && (remainingPool <= 0 || displayed > capOf(k))) return prev;
      if (next < 0) return prev;
      return { ...prev, [k]: next };
    });
  }
  function setExact(k, raw) {
    const n = parseInt(raw, 10);
    setPending((prev) => ({ ...prev, [k]: isNaN(n) || n < 0 ? 0 : n }));
  }
  function startAllocating() {
    setPending({});
    setAllocating(true);
  }
  function cancelAllocating() {
    setPending({});
    setAllocating(false);
    setConfirming(false);
  }
  async function confirmAllocation() {
    if (!canConfirm) return;
    const done = await onAllocate(card.id, pending);
    if (!done) return; // 暗証番号の入力をやめた → 割り振り画面のまま
    setPending({});
    setAllocating(false);
    setConfirming(false);
  }

  return (
    <div style={overlayStyle} onClick={onClose}>
      <div style={{ ...modalCardStyle, maxWidth: 440, maxHeight: "85vh", overflowY: "auto", textAlign: "left" }} onClick={(e) => e.stopPropagation()}>
        <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", marginBottom: 4 }}>
          <h3 style={{ margin: 0, fontSize: 19, color: "#0B3D62" }}>{card.givenName || card.label}</h3>
          <button
            onClick={onClose}
            aria-label="閉じる"
            style={{ border: "none", background: "none", fontSize: 20, color: "#9db3c2", cursor: "pointer", padding: 0, lineHeight: 1 }}
          >
            ✕
          </button>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 8, margin: "10px auto 6px" }}>
          <button
            onClick={onPrev}
            disabled={!onPrev}
            aria-label="前のカード"
            style={{
              flexShrink: 0,
              width: 32,
              height: 32,
              borderRadius: "50%",
              border: "none",
              background: onPrev ? "#EAF4F9" : "transparent",
              color: onPrev ? "#14588C" : "transparent",
              fontSize: 16,
              fontWeight: 900,
              cursor: onPrev ? "pointer" : "default",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            ‹
          </button>
          <div
            style={{
              flex: 1,
              aspectRatio: "1 / 1",
              borderRadius: 20,
              background: card.variant ? card.variant.cardBg : "linear-gradient(135deg,#D6C4F0,#5A3FA0)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              padding: 16,
              boxShadow: "0 10px 24px rgba(11,61,98,0.3), inset 0 0 0 3px rgba(255,255,255,0.6)",
              boxSizing: "border-box",
              cursor: heroSrc ? "zoom-in" : "default",
            }}
            onClick={() => heroSrc && setZoomed(true)}
          >
            {heroSrc ? (
              <img
                src={heroSrc}
                alt={card.label}
                style={{ width: "100%", height: "100%", objectFit: "contain", filter: heroFilter === "none" ? "none" : heroFilter }}
              />
            ) : (
              <span style={{ fontSize: 100 }}>⚗️</span>
            )}
          </div>
          <button
            onClick={onNext}
            disabled={!onNext}
            aria-label="次のカード"
            style={{
              flexShrink: 0,
              width: 32,
              height: 32,
              borderRadius: "50%",
              border: "none",
              background: onNext ? "#EAF4F9" : "transparent",
              color: onNext ? "#14588C" : "transparent",
              fontSize: 16,
              fontWeight: 900,
              cursor: onNext ? "pointer" : "default",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            ›
          </button>
        </div>
        {bubbleText && (
          <div style={{ textAlign: "center", fontSize: 12.5, fontWeight: 700, color: "#7c98aa", marginBottom: 2 }}>{bubbleText}</div>
        )}
        <div style={{ textAlign: "center", fontSize: 15, fontWeight: 900, color: card.isMaster ? "#E0A83E" : "#0B3D62", marginBottom: 14 }}>
          Lv.{card.lv} {card.grandMaster ? "（Grand Master）" : card.isMaster ? "（Master）" : ""}
        </div>

        {triggeringEntry && (
          <>
            <div style={{ fontSize: 12, fontWeight: 700, color: "#7c98aa", marginBottom: 6 }}>配合の記録（タップで上に表示）</div>
            <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "center", gap: 8, marginBottom: 14 }}>
              <RecipeTile
                src={stageImageAt(card.variant.species, lastStageIdx)}
                filter={card.variant.filter}
                cardBg={card.variant.cardBg}
                label={speciesLabel(card.variant.species)}
                selected={previewRecipe === "base"}
                onClick={() => {
                  setPreviewStage(null);
                  setPreviewRecipe(previewRecipe === "base" ? null : "base");
                }}
              />
              <div style={{ fontSize: 18, fontWeight: 900, color: "#7c98aa", marginTop: 24 }}>＋</div>
              <RecipeTile
                src={stageImageAt(triggeringEntry.variant.species, stageCount(triggeringEntry.variant.species) - 1)}
                filter={triggeringEntry.variant.filter}
                cardBg={triggeringEntry.variant.cardBg}
                label={speciesLabel(triggeringEntry.variant.species)}
                selected={previewRecipe === "sub"}
                onClick={() => {
                  setPreviewStage(null);
                  setPreviewRecipe(previewRecipe === "sub" ? null : "sub");
                }}
              />
              <div style={{ fontSize: 18, fontWeight: 900, color: "#7c98aa", marginTop: 24 }}>＝</div>
              <RecipeTile
                src={card.imgSrc}
                filter="none"
                cardBg={card.variant.cardBg}
                label={card.label}
                selected={previewRecipe === "result"}
                onClick={() => {
                  setPreviewStage(null);
                  setPreviewRecipe(previewRecipe === "result" ? null : "result");
                }}
              />
            </div>
          </>
        )}

        {showEvolutionRow && (
          <>
            <div style={{ fontSize: 12, fontWeight: 700, color: "#7c98aa", margin: "12px 0 6px" }}>成長の様子（タップで上に表示）</div>
            <div style={{ display: "flex", gap: 6, marginBottom: 14, flexWrap: "wrap" }}>
              {historyThumbs.map((thumb, i) => {
                const isCurrent = i === trueCurrentIdx;
                const isPreviewed = previewStage === i;
                return (
                  <div
                    key={i}
                    onClick={() => {
                      setPreviewRecipe(null);
                      setPreviewStage(isPreviewed ? null : i);
                    }}
                    style={{
                      width: "calc((100% - 24px) / 5)",
                      aspectRatio: "1 / 1",
                      borderRadius: 8,
                      background: thumb.cardBg,
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      padding: 3,
                      boxSizing: "border-box",
                      boxShadow: isPreviewed ? "0 0 0 2px #3E6FBF" : isCurrent ? "0 0 0 2px #FFE27A" : "none",
                      cursor: "pointer",
                    }}
                  >
                    <img
                      src={thumb.src}
                      alt=""
                      style={{ width: "100%", height: "100%", objectFit: "contain", filter: thumb.filter === "none" ? "none" : thumb.filter }}
                    />
                  </div>
                );
              })}
            </div>
          </>
        )}

        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 6 }}>
          <div style={{ fontSize: 12, fontWeight: 700, color: "#7c98aa" }}>ステータス</div>
          {card.isMaster && !allocating && (
            <button
              onClick={startAllocating}
              style={{ border: "none", background: "#FFE9A8", color: "#5C3A21", fontSize: 11.5, fontWeight: 800, borderRadius: 999, padding: "4px 10px", cursor: "pointer" }}
            >
              ⭐ ステータスに割り振る
            </button>
          )}
        </div>

        {card.isMaster && (
          <div style={{ fontSize: 12, fontWeight: 700, color: remainingPool < 0 ? "#D9455F" : "#4a6c85", marginBottom: 8 }}>
            使える★：残り {remainingPool} 個
          </div>
        )}

        <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 14 }}>
          {STAT_KEYS.map((k) => {
            const delta = pending[k] || 0;
            const rowOverCap = card.stats[k] + delta > capOf(k);
            return (
              <div key={k} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", background: "#F5F9FB", borderRadius: 10, padding: "8px 10px" }}>
                <div style={{ fontSize: 13, fontWeight: 700, color: "#0B3D62" }}>{STAT_LABELS[k]}</div>
                {allocating ? (
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <div style={{ fontSize: 16, fontWeight: 900, color: "#0B3D62", minWidth: 26, textAlign: "right" }}>{card.stats[k]}</div>
                    <button
                      onClick={() => bump(k, -1)}
                      disabled={delta <= 0}
                      style={{ width: 24, height: 24, borderRadius: "50%", border: "none", background: delta > 0 ? "#DCEBF2" : "#EEF3F5", color: delta > 0 ? "#14588C" : "#c2d2da", fontWeight: 900, cursor: delta > 0 ? "pointer" : "default" }}
                    >
                      －
                    </button>
                    <div style={{ display: "flex", alignItems: "center", gap: 2 }}>
                      <span style={{ fontSize: 12.5, fontWeight: 800, color: rowOverCap ? "#D9455F" : delta > 0 ? "#E0A83E" : "#c2d2da" }}>+</span>
                      <input
                        type="number"
                        inputMode="numeric"
                        min={0}
                        value={delta}
                        onFocus={(e) => e.target.select()}
                        onChange={(e) => setExact(k, e.target.value)}
                        style={{
                          width: 44,
                          fontSize: 13,
                          fontWeight: 800,
                          color: rowOverCap ? "#D9455F" : "#0B3D62",
                          border: `1px solid ${rowOverCap ? "#D9455F" : "#BFE3F0"}`,
                          borderRadius: 6,
                          padding: "3px 4px",
                          textAlign: "center",
                          fontFamily: "inherit",
                        }}
                      />
                    </div>
                    <button
                      onClick={() => bump(k, 1)}
                      disabled={remainingPool <= 0 || card.stats[k] + delta >= capOf(k)}
                      style={{
                        width: 24,
                        height: 24,
                        borderRadius: "50%",
                        border: "none",
                        background: remainingPool > 0 && card.stats[k] + delta < capOf(k) ? "#DCEBF2" : "#EEF3F5",
                        color: remainingPool > 0 && card.stats[k] + delta < capOf(k) ? "#14588C" : "#c2d2da",
                        fontWeight: 900,
                        cursor: remainingPool > 0 && card.stats[k] + delta < capOf(k) ? "pointer" : "default",
                      }}
                    >
                      ＋
                    </button>
                    <div style={{ fontSize: 12, color: "#7c98aa" }}>→</div>
                    <div style={{ fontSize: 16, fontWeight: 900, color: rowOverCap ? "#D9455F" : delta > 0 ? "#E0A83E" : "#0B3D62", minWidth: 28 }}>
                      {card.stats[k] + delta}
                    </div>
                  </div>
                ) : (
                  <div style={{ fontSize: 16, fontWeight: 900, color: "#0B3D62" }}>{card.stats[k]}</div>
                )}
              </div>
            );
          })}
        </div>

        {allocating && (overPool || overCapStats.length > 0) && (
          <div style={{ fontSize: 12.5, fontWeight: 700, color: "#D9455F", marginTop: -8, marginBottom: 14 }}>
            {overPool
              ? `★が足りません（使える★は残り ${starsForStats} 個です）`
              : `${overCapStats.map((k) => STAT_LABELS[k]).join("・")}が上限を超えています`}
          </div>
        )}

        {allocating && (
          <div style={{ display: "flex", gap: 10, marginBottom: 14 }}>
            <button
              onClick={cancelAllocating}
              style={{ flex: 1, border: "none", background: "#EEF3F5", color: "#4a6c85", fontWeight: 800, borderRadius: 12, padding: "10px 0", cursor: "pointer" }}
            >
              キャンセル
            </button>
            <button
              onClick={() => canConfirm && setConfirming(true)}
              disabled={!canConfirm}
              style={{
                flex: 1,
                border: "none",
                background: canConfirm ? "#14588C" : "#c2d2da",
                color: "#fff",
                fontWeight: 800,
                borderRadius: 12,
                padding: "10px 0",
                cursor: canConfirm ? "pointer" : "default",
              }}
            >
              決定
            </button>
          </div>
        )}

        {isGrowing ? (
          <>
            <div style={{ fontSize: 12, fontWeight: 700, color: "#7c98aa", marginBottom: 6 }}>育成中のスケジュール</div>
            <div style={{ background: "#F5F9FB", borderRadius: 10, padding: "10px 12px", fontSize: 13, color: "#4a6c85", lineHeight: 1.8 }}>
              <div style={{ fontWeight: 800, color: "#0B3D62" }}>{card.fromTitle || "無題のスケジュール"}</div>
              {card.startDate && card.endDate && (
                <div>
                  期間：{card.startDate} 〜 {card.endDate}
                </div>
              )}
              <div>⭐ 今のスタンプ数：{card.stamps}個</div>
              <div>達成度：{card.currentPct}%</div>
            </div>
          </>
        ) : isSchedule ? (
          <>
            <div style={{ fontSize: 12, fontWeight: 700, color: "#7c98aa", marginBottom: 6 }}>獲得したスケジュール</div>
            <div style={{ background: "#F5F9FB", borderRadius: 10, padding: "10px 12px", fontSize: 13, color: "#4a6c85", lineHeight: 1.8 }}>
              <div style={{ fontWeight: 800, color: "#0B3D62" }}>{card.fromTitle || "無題のスケジュール"}</div>
              {card.startDate && card.endDate && (
                <div>
                  期間：{card.startDate} 〜 {card.endDate}
                </div>
              )}
              <div>⭐ 獲得スタンプ：{card.stars}個</div>
              {card.achvTotals && (card.achvTotals.minutes > 0 || card.achvTotals.pages > 0 || card.achvTotals.problems > 0 || card.achvTotals.km > 0 || customTotalsText(card.achvTotals).length > 0) && (
                <div>
                  取り組んだ内容：
                  {card.achvTotals.minutes > 0 ? `⏱${formatMinutes(card.achvTotals.minutes)} ` : ""}
                  {card.achvTotals.pages > 0 ? `📖${card.achvTotals.pages}ページ ` : ""}
                  {card.achvTotals.problems > 0 ? `✏️${card.achvTotals.problems}問 ` : ""}
                  {card.achvTotals.km > 0 ? `🏃${Math.round(card.achvTotals.km * 10) / 10}km ` : ""}
                  {customTotalsText(card.achvTotals).join(" ")}
                </div>
              )}
              {card.earnedAt && <div>達成日：{card.earnedAt}</div>}
            </div>
          </>
        ) : (
          <>
            <div style={{ fontSize: 12, fontWeight: 700, color: "#7c98aa", marginBottom: 6 }}>配合の記録</div>
            <div style={{ background: "#F5F9FB", borderRadius: 10, padding: "10px 12px", fontSize: 13, color: "#4a6c85", lineHeight: 1.8 }}>
              <div>元のファミリアカード：{card.fromTitle}</div>
              {card.earnedAt && <div>配合した日：{card.earnedAt}</div>}
            </div>
          </>
        )}

        {(card.combinedFrom || []).map((cf, i) => (
          <div key={i} style={{ marginTop: 10 }}>
            <div style={{ fontSize: 12, fontWeight: 700, color: "#7c98aa", marginBottom: 6 }}>
              配合で加わったスケジュール{cf.label ? `（${cf.label}）` : ""}
            </div>
            <div style={{ background: "#F5F9FB", borderRadius: 10, padding: "10px 12px", fontSize: 13, color: "#4a6c85", lineHeight: 1.8 }}>
              <div style={{ fontWeight: 800, color: "#0B3D62" }}>{cf.fromTitle || "無題のスケジュール"}</div>
              {cf.startDate && cf.endDate && (
                <div>
                  期間：{cf.startDate} 〜 {cf.endDate}
                </div>
              )}
              {typeof cf.stars === "number" && <div>⭐ 獲得スタンプ：{cf.stars}個</div>}
              {cf.earnedAt && <div>達成日：{cf.earnedAt}</div>}
            </div>
          </div>
        ))}
      </div>

      {confirming && (
        <div style={overlayStyle} onClick={() => setConfirming(false)}>
          <div style={{ ...modalCardStyle, maxWidth: 320 }} onClick={(e) => e.stopPropagation()}>
            <h3 style={{ margin: "0 0 12px", fontSize: 17, color: "#0B3D62" }}>これで良いですか？</h3>
            <div style={{ display: "flex", flexDirection: "column", gap: 6, marginBottom: 16, textAlign: "left" }}>
              {STAT_KEYS.filter((k) => (pending[k] || 0) > 0).map((k) => (
                <div key={k} style={{ display: "flex", justifyContent: "space-between", fontSize: 14, color: "#0B3D62" }}>
                  <span style={{ fontWeight: 700 }}>{STAT_LABELS[k]}</span>
                  <span>
                    +{pending[k]}（{card.stats[k]} → {card.stats[k] + pending[k]}）
                  </span>
                </div>
              ))}
            </div>
            <div style={{ fontSize: 13, fontWeight: 800, color: "#E0A83E", marginBottom: 16 }}>⭐ {pendingTotal}個 使います</div>
            <div style={{ display: "flex", gap: 10 }}>
              <button onClick={() => setConfirming(false)} style={modalBtnStyle}>
                いいえ
              </button>
              <button onClick={confirmAllocation} style={{ ...modalBtnStyle, background: "#14588C", color: "#fff", border: "none" }}>
                はい
              </button>
            </div>
          </div>
        </div>
      )}

      {zoomed && heroSrc && (
        <div
          onClick={() => setZoomed(false)}
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(11,61,98,0.85)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 2100,
            padding: 24,
            cursor: "zoom-out",
          }}
        >
          <button
            onClick={() => setZoomed(false)}
            aria-label="閉じる"
            style={{
              position: "fixed",
              top: 16,
              right: 20,
              border: "none",
              background: "rgba(255,255,255,0.9)",
              color: "#0B3D62",
              fontSize: 20,
              width: 36,
              height: 36,
              borderRadius: "50%",
              cursor: "pointer",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            ✕
          </button>
          <img
            src={heroSrc}
            alt={card.label}
            onClick={(e) => e.stopPropagation()}
            style={{
              maxWidth: "100%",
              maxHeight: "100%",
              objectFit: "contain",
              filter: heroFilter === "none" ? "none" : heroFilter,
              cursor: "default",
            }}
          />
        </div>
      )}
    </div>
  );
}

// One tile in the ベース＋サブ＝結果 recipe row — a small square image with
// its species/fusion name underneath.
function RecipeTile({ src, filter, cardBg, label, selected, onClick }) {
  return (
    <div style={{ width: 68, textAlign: "center", cursor: onClick ? "pointer" : "default" }} onClick={onClick}>
      <div
        style={{
          width: 68,
          height: 68,
          borderRadius: 10,
          background: cardBg,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: 4,
          boxShadow: selected ? "0 0 0 2px #3E6FBF, 0 4px 10px rgba(11,61,98,0.2)" : "0 4px 10px rgba(11,61,98,0.2)",
          boxSizing: "border-box",
        }}
      >
        {src ? (
          <img src={src} alt={label} style={{ width: "100%", height: "100%", objectFit: "contain", filter: filter === "none" ? "none" : filter }} />
        ) : (
          <span style={{ fontSize: 26 }}>⚗️</span>
        )}
      </div>
      <div style={{ fontSize: 10.5, fontWeight: 700, color: "#4a6c85", marginTop: 3, lineHeight: 1.2 }}>{label}</div>
    </div>
  );
}

function BreedPage({ masterCards, partialCards = [], onFinalize, onClose }) {
  const [baseId, setBaseId] = useState(null);
  const [subId, setSubId] = useState(null);
  const [confirming, setConfirming] = useState(false);

  useEffect(() => {
    window.scrollTo(0, 0);
  }, []);

  function handleTap(id) {
    if (partialCards.some((c) => c.id === id)) {
      // 途中のカードはサブ専用
      setSubId(id === subId ? null : id);
      return;
    }
    if (id === baseId) {
      setBaseId(null);
      return;
    }
    if (id === subId) {
      setSubId(null);
      return;
    }
    if (!baseId) {
      setBaseId(id);
      return;
    }
    if (!subId) {
      setSubId(id);
      return;
    }
    // both slots already filled — swap in the new pick as サブ
    setSubId(id);
  }

  const base = masterCards.find((c) => c.id === baseId);
  const sub = masterCards.find((c) => c.id === subId) || partialCards.find((c) => c.id === subId);
  const combined = base && sub ? combineStats(base.stats, sub.stats) : null;
  const combinedLv = base && sub ? combineLevel(base.lv, sub.lv) : null;
  const willGrandMaster =
    base && sub && sub.isMaster && base.variant && sub.variant && !base.grandMaster ? getGrandMasterCombo(base.variant.species, sub.variant.species) : null;

  return (
    <div style={{ minHeight: "100vh", background: bg, fontFamily: "'Zen Maru Gothic', 'Hiragino Maru Gothic ProN', sans-serif", padding: "28px 16px" }}>
      <div style={{ maxWidth: 480, margin: "0 auto" }}>
        <button
          onClick={onClose}
          style={{ background: "none", border: "none", color: "#EAF7FB", fontWeight: 700, fontSize: 15, cursor: "pointer", marginBottom: 14, fontFamily: "inherit", padding: 0 }}
        >
          ← もどる
        </button>
        <h1 style={{ fontFamily: "'Kaisei Decol', serif", color: "#fff", fontSize: 24, textAlign: "center", textShadow: "0 2px 8px rgba(11,61,98,0.5)", marginBottom: 6 }}>
          ⚗️ ファミリア配合
        </h1>
        <p style={{ textAlign: "center", color: "#EAF7FB", fontSize: 13, marginBottom: 18, lineHeight: 1.7 }}>
          「ベース」と「サブ」を1枚ずつ選んでください。配合すると、ベースのLVとステータスにサブの分が合計され、サブのファミリアカードはなくなります。グランドマスターもベース・サブとして使え、LVとステータスを上げられます。
        </p>

        <div style={{ fontSize: 12, color: "#EAF7FB", fontWeight: 700, marginBottom: 8 }}>Masterのファミリアカード一覧</div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 18, marginBottom: 22 }}>
          {masterCards.map((c) => (
            <CardTile
              key={c.id}
              card={c}
              selected={c.id === baseId || c.id === subId}
              roleLabel={c.id === baseId ? "ベース" : c.id === subId ? "サブ" : null}
              onOpen={() => handleTap(c.id)}
            />
          ))}
        </div>

        {partialCards.length > 0 && (
          <>
            <div style={{ fontSize: 12, color: "#EAF7FB", fontWeight: 700, marginBottom: 2 }}>育成中のカード（サブ専用）</div>
            <div style={{ fontSize: 11, color: "#CFE9F3", marginBottom: 8 }}>LVとステータスだけベースに加わります。進化（グランドマスターへの変化）には関わりません。</div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 18, marginBottom: 22 }}>
              {partialCards.map((c) => (
                <CardTile key={c.id} card={c} selected={c.id === subId} roleLabel={c.id === subId ? "サブ" : null} onOpen={() => handleTap(c.id)} />
              ))}
            </div>
          </>
        )}

        <div style={{ display: "flex", gap: 10, alignItems: "flex-start", justifyContent: "center", marginBottom: 6 }}>
          <StatSlotCard label="ベース" accent="#FFE27A" card={base} />
          <div style={{ color: "#fff", fontSize: 22, fontWeight: 900, marginTop: 60, flexShrink: 0 }}>＋</div>
          <StatSlotCard label="サブ" accent="#9FD8EE" card={sub} />
        </div>

        <div style={{ textAlign: "center", color: "#EAF7FB", fontSize: 22, fontWeight: 900, margin: "4px 0 10px" }}>↓</div>
        <div style={{ display: "flex", justifyContent: "center", marginBottom: 18 }}>
          <ResultStatCard base={base} combined={combined} combinedLv={combinedLv} willGrandMaster={willGrandMaster} />
        </div>

        {base && sub && !confirming && (
          <button
            onClick={() => setConfirming(true)}
            style={{ width: "100%", padding: "14px 0", borderRadius: 16, border: "none", background: "linear-gradient(135deg,#B48CE0,#5A3FA0)", color: "#fff", fontWeight: 900, fontSize: 16, cursor: "pointer", fontFamily: "inherit", marginBottom: 18 }}
          >
            この内容で配合する
          </button>
        )}

        {confirming && (
          <div style={{ background: "#FFF7E0", border: "2px solid #F4C95D", borderRadius: 14, padding: 16, marginBottom: 18, textAlign: "center" }}>
            <p style={{ fontSize: 14.5, color: "#5C3A21", fontWeight: 700, margin: "0 0 12px" }}>
              これでよいですか？サブの「{sub.label}」のファミリアカードはなくなります。
            </p>
            <div style={{ display: "flex", gap: 10 }}>
              <button
                onClick={() => setConfirming(false)}
                style={{ flex: 1, padding: "12px 0", borderRadius: 12, border: "2px solid #d7ecf3", background: "#fff", color: "#5a7d94", fontWeight: 700, cursor: "pointer", fontFamily: "inherit" }}
              >
                いいえ、やめる
              </button>
              <button
                onClick={async () => {
                  const done = await onFinalize(base.id, sub.id);
                  if (done) onClose();
                }}
                style={{ flex: 1, padding: "12px 0", borderRadius: 12, border: "none", background: "#5A3FA0", color: "#fff", fontWeight: 700, cursor: "pointer", fontFamily: "inherit" }}
              >
                はい、配合する
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

// Stat-icon shown before each stat row on the 配合 cards — decorative only.
const STAT_ICONS = { hp: "❤️", mp: "💧", power: "⚔️", defense: "🛡️", speed: "💨", wisdom: "✨" };

// One side of the 配合 picker — the ベース or サブ slot, showing the full
// stat sheet for whichever card is selected there (or an empty placeholder
// prompting a pick from the list below).
function StatSlotCard({ label, accent, card }) {
  return (
    <div style={{ flex: 1, minWidth: 0, background: "#fff", borderRadius: 16, padding: "10px 8px", boxShadow: "0 8px 18px rgba(11,61,98,0.25)" }}>
      <div style={{ textAlign: "center", fontSize: 11, fontWeight: 900, color: "#5C3A21", background: accent, borderRadius: 999, padding: "2px 0", marginBottom: 8 }}>
        {label}
      </div>
      <div
        style={{
          width: "100%",
          maxWidth: 130,
          aspectRatio: "1 / 1",
          margin: "0 auto 6px",
          borderRadius: 12,
          background: card ? (card.variant ? card.variant.cardBg : "linear-gradient(135deg,#D6C4F0,#5A3FA0)") : "#fff",
          border: card ? "none" : "2px dashed #d7ecf3",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: card ? 5 : 0,
          boxSizing: "border-box",
        }}
      >
        {card &&
          (card.imgSrc ? (
            <img
              src={card.imgSrc}
              alt={card.label}
              style={{ width: "100%", height: "100%", objectFit: "contain", filter: card.variant && card.variant.filter === "none" ? "none" : card.variant ? card.variant.filter : "none" }}
            />
          ) : (
            <span style={{ fontSize: 30 }}>⚗️</span>
          ))}
      </div>
      <div style={{ textAlign: "center", fontSize: 11.5, fontWeight: 800, color: card ? "#0B3D62" : "#c2d2da", marginBottom: 2 }}>
        {card ? card.label : "下の一覧からタップして選択"}
      </div>
      <div style={{ textAlign: "center", fontSize: 11, fontWeight: 700, color: card ? "#E0A83E" : "#c2d2da", marginBottom: 6 }}>
        {card ? `Lv.${card.lv}` : "Lv.—"}
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        {STAT_KEYS.map((k) => (
          <div key={k} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 12.5, color: "#4a6c85", background: "#F5F9FB", borderRadius: 6, padding: "3px 7px" }}>
            <span>
              {STAT_ICONS[k]} {STAT_LABELS[k]}
            </span>
            <span style={{ fontWeight: 800, fontSize: 14, color: card ? "#0B3D62" : "#c2d2da" }}>{card ? card.stats[k] : "—"}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

// The combined-result preview — ベース's own art/name (or the グランドマス
// ター fusion's, if this pair matches a combo) with the summed stats.
function ResultStatCard({ base, combined, combinedLv, willGrandMaster }) {
  const [expanded, setExpanded] = useState(false);
  const ready = !!(base && combined);
  const displayLabel = ready ? (willGrandMaster ? willGrandMaster.name : base.label) : null;
  const displayImg = ready ? (willGrandMaster && willGrandMaster.img ? willGrandMaster.img : base.imgSrc) : null;
  const displayFilter = ready
    ? willGrandMaster && willGrandMaster.img
      ? "none"
      : base.variant && base.variant.filter === "none"
      ? "none"
      : base.variant
      ? base.variant.filter
      : "none"
    : "none";
  return (
    <div style={{ width: "100%", maxWidth: 440, background: "#fff", borderRadius: 16, padding: "12px 14px", boxShadow: "0 10px 22px rgba(11,61,98,0.3)", border: "2px solid #FFE27A", boxSizing: "border-box" }}>
      <div style={{ textAlign: "center", fontSize: 12, fontWeight: 900, color: "#5C3A21", background: "#FFE27A", borderRadius: 999, padding: "3px 0", marginBottom: 8 }}>
        配合後のファミリア
      </div>
      <div
        onClick={ready && displayImg ? () => setExpanded(true) : undefined}
        style={{
          width: "100%",
          maxWidth: 340,
          aspectRatio: "1 / 1",
          margin: "0 auto 8px",
          borderRadius: 14,
          background: ready ? (base.variant ? base.variant.cardBg : "linear-gradient(135deg,#D6C4F0,#5A3FA0)") : "#fff",
          border: ready ? "none" : "2px dashed #d7ecf3",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: ready ? 10 : 0,
          boxSizing: "border-box",
          cursor: ready && displayImg ? "pointer" : "default",
        }}
      >
        {ready &&
          (displayImg ? (
            <img src={displayImg} alt={displayLabel} style={{ width: "100%", height: "100%", objectFit: "contain", filter: displayFilter }} />
          ) : (
            <span style={{ fontSize: 60 }}>⚗️</span>
          ))}
      </div>
      <div style={{ textAlign: "center", fontSize: 16, fontWeight: 900, color: ready ? "#0B3D62" : "#c2d2da", marginBottom: 3 }}>
        {ready ? displayLabel : "ベースとサブを選ぶとここに表示されます"}
      </div>
      {ready && willGrandMaster && (
        <div style={{ textAlign: "center", fontSize: 12.5, fontWeight: 800, color: "#E0A83E", marginBottom: 3 }}>⭐ グランドマスターに変化！</div>
      )}
      <div style={{ textAlign: "center", fontSize: 14.5, fontWeight: 800, color: ready ? "#E0A83E" : "#c2d2da", marginBottom: 10 }}>
        {ready ? `Lv.${combinedLv}` : "Lv.—"}
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(2, 1fr)", gap: 6 }}>
        {STAT_KEYS.map((k) => (
          <div key={k} style={{ background: "#F5F9FB", borderRadius: 8, padding: "6px 8px", textAlign: "center" }}>
            <div style={{ fontSize: 11.5, fontWeight: 700, color: "#7c98aa" }}>
              {STAT_ICONS[k]} {STAT_LABELS[k]}
            </div>
            <div style={{ fontSize: 17, fontWeight: 900, color: ready ? "#0B3D62" : "#c2d2da" }}>{ready ? combined[k] : "—"}</div>
          </div>
        ))}
      </div>

      {expanded && (
        <div
          onClick={() => setExpanded(false)}
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(11,61,98,0.85)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 2000,
            padding: 24,
          }}
        >
          <div
            style={{
              width: "min(92vw, 92vh, 520px)",
              aspectRatio: "1 / 1",
              borderRadius: 20,
              background: base.variant ? base.variant.cardBg : "linear-gradient(135deg,#D6C4F0,#5A3FA0)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              padding: 18,
              boxShadow: "0 20px 50px rgba(0,0,0,0.5)",
              boxSizing: "border-box",
            }}
          >
            <img src={displayImg} alt={displayLabel} style={{ width: "100%", height: "100%", objectFit: "contain", filter: displayFilter }} />
          </div>
        </div>
      )}
    </div>
  );
}

const iconBtnStyle = {
  width: 40,
  height: 40,
  borderRadius: "50%",
  border: "none",
  background: "rgba(255,255,255,0.3)",
  color: "#fff",
  fontSize: 18,
  cursor: "pointer",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
};

const actionBtnStyle = {
  flex: 1,
  border: "none",
  borderRadius: 14,
  padding: "13px 0",
  fontWeight: 900,
  fontSize: 14.5,
  color: "#fff",
  cursor: "pointer",
  fontFamily: "inherit",
  boxShadow: "0 8px 18px rgba(0,0,0,0.25)",
};

const linkBtnStyle = {
  display: "inline-block",
  background: "none",
  border: "none",
  color: "#EAF7FB",
  fontSize: 13,
  fontWeight: 700,
  textDecoration: "underline",
  cursor: "pointer",
  fontFamily: "inherit",
  padding: 0,
};

const emptyCardStyle = {
  background: "rgba(255,255,255,0.9)",
  borderRadius: 14,
  padding: 16,
  color: "#7c98aa",
  fontSize: 13.5,
  lineHeight: 1.6,
};

const overlayStyle = {
  position: "fixed",
  inset: 0,
  background: "rgba(11,61,98,0.55)",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  zIndex: 1000,
  padding: 20,
};

const modalCardStyle = {
  background: "#fff",
  borderRadius: 20,
  padding: 24,
  maxWidth: 340,
  width: "100%",
  textAlign: "center",
};

const modalBtnStyle = {
  flex: 1,
  padding: "12px 0",
  borderRadius: 12,
  fontWeight: 700,
  cursor: "pointer",
  fontFamily: "inherit",
  fontSize: 15,
};

function ZukanPage({ gender, hasDiet, schedules, profile, onClose }) {
  const [tab, setTab] = useState(gender === "diet" || !gender ? "girl" : gender);
  const [zoom, setZoom] = useState(null); // { img, name, filter }
  // ダイエット用スタンプ帳は全種族が出るので、女の子／男の子のタブで分けて表示する。
  // 大人用スケジュールのあるスタンプ帳は、全種族が出るので女の子／男の子のタブで分ける
  const isDiet = gender === "diet" || !!hasDiet;
  const theme = isDiet || !gender ? tab : gender;

  // 色違いごとの「いちばん育ったステージ」（配合で消費されたカードも含む）。
  // ・正式にカードをもらった／配合に使った／認定前でもマスターまで育った → マスター
  // ・育成中 → いまの成長段階（卵は、かえってから載る＝何が生まれるかはナイショ）
  const reached = {}; // variantKey（全種族で重複なし）-> 最高ステージ番号（-1 = 未発見）
  const consumed = profile.consumedScheduleCards || [];
  const overrides = profile.cardOverrides || {};
  const bump = (key, idx) => {
    if (reached[key] === undefined || idx > reached[key]) reached[key] = idx;
  };
  schedules.forEach((s) => {
    if (s.awardedCard) {
      const t = s.awardedCard.theme || s.theme;
      const v = getVariant(t, s.awardedCard.variant);
      bump(v.key, stageCount(v.species) - 1);
      return;
    }
    if (!s.cardEligible && !overrides[s.id]) return;
    const v = getVariant(s.theme, s.mascotVariant);
    const last = stageCount(v.species) - 1;
    const idx = stageIndex(v.species, s.currentPct);
    bump(v.key, consumed.includes(s.id) || overrides[s.id] ? last : idx >= 1 ? idx : -1);
  });
  const owned = { has: (k) => reached[k] !== undefined && reached[k] >= 0 };
  const stageLabels = (n) => (n >= 6 ? ["卵", "幼年期", "少年期", "青年期", "成熟期", "マスター"] : ["卵", "幼年期", "青年期", "成熟期", "マスター"]);
  const gmNames = new Set();
  Object.values(profile.cardOverrides || {}).forEach((o) => {
    if (o && o.grandMaster && o.grandMaster.name) gmNames.add(o.grandMaster.name);
  });

  const groups = speciesGroupsForTheme(theme);
  const speciesKeys = groups.map((g) => g[0].species);
  const speciesKnown = (sp) => groups.some((g) => g[0].species === sp && g.some((v) => owned.has(v.key)));
  const total = groups.reduce((n, g) => n + g.length, 0);
  const got = groups.reduce((n, g) => n + g.filter((v) => reached[v.key] === stageCount(v.species) - 1).length, 0);
  let gmGot = 0;
  speciesKeys.forEach((b) => speciesKeys.forEach((f) => {
    const c = GRAND_MASTER_COMBOS[b] && GRAND_MASTER_COMBOS[b][f];
    if (c && gmNames.has(c.name)) gmGot++;
  }));

  const cell = { borderRadius: 10, background: "#fff", border: "2px solid #E3EEF3", aspectRatio: "1 / 1", display: "flex", alignItems: "center", justifyContent: "center", overflow: "hidden", position: "relative" };

  return (
    <div style={{ minHeight: "100vh", background: bg, padding: "20px 12px 50px", fontFamily: "'Kaisei Decol', 'Hiragino Maru Gothic ProN', sans-serif" }}>
      <div style={{ maxWidth: 480, margin: "0 auto", background: "#FFFBF3", borderRadius: 22, padding: 16, boxShadow: "0 20px 50px rgba(11,61,98,0.35)" }}>
        <button onClick={onClose} style={{ background: "none", border: "none", color: "#14588C", fontWeight: 700, cursor: "pointer", fontSize: 15, fontFamily: "inherit", padding: 0, marginBottom: 8 }}>
          ← もどる
        </button>
        <h2 style={{ margin: "0 0 10px", color: "#0B3D62", fontSize: 22 }}>📚 ファミリアずかん</h2>
        {(!gender || isDiet) && (
          <div style={{ display: "flex", gap: 6, marginBottom: 10 }}>
            {[["girl", "👧 女の子"], ["boy", "👦 男の子"]].map(([k, l]) => (
              <button key={k} onClick={() => setTab(k)} style={{ flex: 1, border: "none", borderRadius: 10, padding: "8px 0", fontWeight: 800, fontFamily: "inherit", cursor: "pointer", background: tab === k ? "#14588C" : "#EAF4F9", color: tab === k ? "#fff" : "#14588C" }}>
                {l}
              </button>
            ))}
          </div>
        )}
        <div style={{ fontSize: 13, color: "#4a6c85", marginBottom: 12, fontWeight: 700 }}>
          マスターまで育てた {got} / {total}　・　グランドマスター {gmGot} / {speciesKeys.length * speciesKeys.length}
        </div>

        <div style={{ fontWeight: 900, color: "#0B3D62", marginBottom: 6 }}>🎴 ファミリアカード</div>
        <div style={{ fontSize: 11.5, color: "#7c98aa", marginBottom: 8 }}>卵からマスターまで、育った姿が順番にひらいていきます。</div>
        {groups.map((g) => (
          <div key={g[0].species} style={{ marginBottom: 14 }}>
            <div style={{ fontSize: 13, fontWeight: 800, color: "#14588C", marginBottom: 4 }}>{g.some((v) => owned.has(v.key)) ? speciesLabel(g[0].species) : "？？？"}</div>
            {g.map((v) => {
              const key = v.key;
              const top = reached[key] === undefined ? -1 : reached[key];
              const n = stageCount(v.species);
              const labels = stageLabels(n);
              return (
                <div key={v.key} style={{ marginBottom: 8 }}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: top >= 0 ? "#3d5a6c" : "#B7C4CC", marginBottom: 2 }}>{top >= 0 ? v.name : "？？？"}</div>
                  <div style={{ display: "grid", gridTemplateColumns: `repeat(${n}, 1fr)`, gap: 4 }}>
                    {Array.from({ length: n }).map((_, i) => {
                      const open = i <= top;
                      const img = stageImageAt(v.species, i);
                      return (
                        <div key={i}>
                          <div
                            style={{ ...cell, borderRadius: 8, background: open ? v.cardBg : "#F1F6F9", cursor: open ? "pointer" : "default" }}
                            onClick={() => open && setZoom({ img, name: `${v.name}（${labels[i]}）`, filter: v.filter })}
                          >
                            {open ? <img src={img} alt={labels[i]} style={{ width: "100%", height: "100%", objectFit: "contain", filter: v.filter }} /> : <span style={{ fontSize: 16, fontWeight: 900, color: "#B7C4CC" }}>？</span>}
                          </div>
                          <div style={{ fontSize: 8.5, textAlign: "center", color: open ? "#5a7d94" : "#B7C4CC", marginTop: 1 }}>{open ? labels[i] : "？？"}</div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        ))}

        <div style={{ fontWeight: 900, color: "#0B3D62", margin: "16px 0 4px" }}>⚗️ グランドマスター</div>
        <div style={{ fontSize: 11.5, color: "#7c98aa", marginBottom: 6 }}>たて：ベース　よこ：配合した相手</div>
        <div style={{ display: "grid", gridTemplateColumns: `34px repeat(${speciesKeys.length}, 1fr)`, gap: 4, alignItems: "start" }}>
          <div />
          {speciesKeys.map((f) => (
            <div key={f} style={{ fontSize: 9.5, fontWeight: 800, color: "#14588C", textAlign: "center" }}>{speciesKnown(f) ? speciesLabel(f) : "？？？"}</div>
          ))}
          {speciesKeys.map((b) => (
            <React.Fragment key={b}>
              <div style={{ fontSize: 9.5, fontWeight: 800, color: "#14588C" }}>{speciesKnown(b) ? speciesLabel(b) : "？？？"}</div>
              {speciesKeys.map((f) => {
                const c = GRAND_MASTER_COMBOS[b] && GRAND_MASTER_COMBOS[b][f];
                const has = !!c && gmNames.has(c.name);
                return (
                  <div key={f}>
                    <div style={{ ...cell, borderRadius: 8, background: has ? "linear-gradient(135deg,#EFE3FF,#C9B3F2)" : "#F1F6F9", cursor: has && c.img ? "pointer" : "default" }} onClick={() => has && c.img && setZoom({ img: c.img, name: c.name, filter: "none" })}>
                      {has ? (c.img ? <img src={c.img} alt={c.name} style={{ width: "100%", height: "100%", objectFit: "contain" }} /> : <span>⚗️</span>) : <span style={{ fontSize: 18, fontWeight: 900, color: "#B7C4CC" }}>？</span>}
                    </div>
                    <div style={{ fontSize: 8.5, textAlign: "center", color: has ? "#3d5a6c" : "#B7C4CC", marginTop: 2, lineHeight: 1.15, minHeight: 20, wordBreak: "break-all" }}>{has ? c.name : "？？？"}</div>
                  </div>
                );
              })}
            </React.Fragment>
          ))}
        </div>
      </div>

      {zoom && (
        <div onClick={() => setZoom(null)} style={{ position: "fixed", inset: 0, background: "rgba(5,25,45,0.8)", zIndex: 1000, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", padding: 20 }}>
          <img src={zoom.img} alt={zoom.name} style={{ maxWidth: "90%", maxHeight: "65vh", objectFit: "contain", filter: zoom.filter }} />
          <div style={{ color: "#fff", fontWeight: 900, fontSize: 20, marginTop: 12 }}>{zoom.name}</div>
        </div>
      )}
    </div>
  );
}

function ProfileSetupScreen({ initial, isNew, onSave, onCancel, onRequestDelete }) {
  const [name, setName] = useState(initial.name || "");
  const [birthdate, setBirthdate] = useState(initial.birthdate || "");
  const [pin, setPin] = useState(initial.pin || "");
  const [gender, setGender] = useState(initial.gender || "");
  const genderLocked = !!initial.gender;
  const [dupProfile, setDupProfile] = useState(null); // { id, name } | null
  const [checking, setChecking] = useState(false);
  const pinValid = pin.length >= 4 && pin.length <= 6;
  const canSave = !!name.trim() && !!birthdate && pinValid && (!isNew || !!gender);

  async function handleSaveClick() {
    if (!canSave) return;
    setDupProfile(null);

    if (isNew) {
      setChecking(true);
      try {
        const { data } = await supabase
          .from("profiles")
          .select("id, blob")
          .eq("blob->>name", name.trim())
          .eq("blob->>birthdate", birthdate);
        if (data && data.length > 0) {
          setDupProfile({ id: data[0].id, name: (data[0].blob && data[0].blob.name) || name.trim() });
          setChecking(false);
          return;
        }
      } catch (e) {}
      setChecking(false);
    }

    onSave(name, birthdate, pin, gender);
  }

  return (
    <div style={{ minHeight: "100vh", background: bg, padding: "28px 16px", display: "flex", justifyContent: "center" }}>
      <div style={{ background: "linear-gradient(180deg,#FFFBF3,#FFF7EC)", borderRadius: 24, padding: 26, maxWidth: 420, width: "100%", height: "fit-content", boxShadow: "0 20px 50px rgba(11,61,98,0.35)" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 14, marginBottom: 10 }}>
          <a href={window.location.pathname} style={{ textDecoration: "none", color: "#14588C", fontWeight: 700, fontSize: 15 }}>
            🏠 トップへ
          </a>
          {onCancel && (
            <button onClick={onCancel} style={{ background: "none", border: "none", color: "#14588C", fontWeight: 700, cursor: "pointer", fontSize: 15, fontFamily: "inherit" }}>
              ← もどる
            </button>
          )}
        </div>
        <h1 style={{ fontFamily: "'Kaisei Decol', serif", fontSize: 26, color: "#0B3D62", margin: "0 0 6px" }}>
          {isNew ? "スタンプ帳をつくろう" : "プロフィールを編集する"}
        </h1>
        <p style={{ color: "#4a6c85", fontSize: 14.5, marginBottom: 20 }}>
          名前と生年月日だけの、かんたんなプロフィールです。むずかしい登録は必要ありません。
        </p>

        <label style={{ display: "block", fontWeight: 700, fontSize: 15, marginBottom: 6, color: "#14588C" }}>
          スタンプ帳の種類{isNew ? "" : genderLocked ? "（変更できません）" : "（未設定）"}
        </label>
        <div style={{ display: "flex", gap: 10, marginBottom: 6 }}>
          {[["girl", "👧 女の子"], ["boy", "👦 男の子"], ["diet", "🌿 ダイエット"]].map(([k, label]) => {
            const on = gender === k;
            return (
              <button
                key={k}
                type="button"
                disabled={genderLocked}
                onClick={() => setGender(k)}
                style={{
                  flex: 1,
                  padding: "14px 0",
                  borderRadius: 14,
                  border: on ? "3px solid #14588C" : "2px solid #BFE3F0",
                  background: on ? (k === "girl" ? "linear-gradient(135deg,#FFD6E2,#FFE9B8)" : k === "diet" ? "linear-gradient(135deg,#CFF3DE,#A9DEC4)" : "linear-gradient(135deg,#D9C09A,#F0D9A8)") : "#fff",
                  color: on ? "#0B3D62" : "#7c98aa",
                  fontWeight: 900,
                  fontSize: 15,
                  whiteSpace: "nowrap",
                  fontFamily: "inherit",
                  cursor: genderLocked ? "default" : "pointer",
                  opacity: genderLocked && !on ? 0.4 : 1,
                }}
              >
                {label}
              </button>
            );
          })}
        </div>
        <p style={{ color: "#7c98aa", fontSize: 12.5, marginTop: 0, marginBottom: 18, lineHeight: 1.5 }}>
          女の子用は女の子の、男の子用は男の子のファミリアが登場します。ダイエットは大人が使う場合に選んでください（女の子・男の子デザインのスケジュールも作れます）。大人用（ダイエット）のスケジュールは、どの種類のスタンプ帳にも追加できます。あとから変更できません。
        </p>

        <label style={{ display: "block", fontWeight: 700, fontSize: 15, marginBottom: 6, color: "#14588C" }}>なまえ</label>
        <input
          value={name}
          onChange={(e) => {
            setName(e.target.value);
            setDupProfile(null);
          }}
          placeholder="例）美月"
          style={{ width: "100%", padding: "12px 14px", borderRadius: 12, border: "2px solid #BFE3F0", fontSize: 16, fontFamily: "inherit", marginBottom: 18, boxSizing: "border-box" }}
        />

        <label style={{ display: "block", fontWeight: 700, fontSize: 15, marginBottom: 6, color: "#14588C" }}>生年月日</label>
        <div style={{ marginBottom: 22 }}>
          <BirthdateSelects
            value={birthdate}
            onChange={(v) => {
              setBirthdate(v);
              setDupProfile(null);
            }}
          />
        </div>

        <label style={{ display: "block", fontWeight: 700, fontSize: 15, marginBottom: 6, color: "#14588C" }}>
          保護者用 暗証番号（数字4〜6桁）
        </label>
        <input
          type="password"
          inputMode="numeric"
          autoComplete="off"
          value={pin}
          onChange={(e) => setPin(e.target.value.replace(/[^0-9]/g, "").slice(0, 6))}
          placeholder="例）1234"
          style={{ width: "100%", padding: "11px 12px", borderRadius: 12, border: "2px solid #BFE3F0", fontSize: 15, fontFamily: "inherit", marginBottom: 8, boxSizing: "border-box" }}
        />
        <p style={{ color: "#7c98aa", fontSize: 12.5, marginTop: 0, marginBottom: 22, lineHeight: 1.5 }}>
          「景品を編集する」を開くときにこの番号の入力が必要になります（お子さんが誤って変更しないためです）。同じ名前のお子さんがいても、生年月日でスタンプ帳を区別できます。
        </p>

        {dupProfile && (
          <div style={{ background: "#FFF3E0", border: "2px solid #F4C95D", borderRadius: 14, padding: "12px 14px", marginBottom: 16 }}>
            <p style={{ margin: "0 0 8px", color: "#8B5E34", fontWeight: 800, fontSize: 14.5 }}>
              🌟 そのスタンプ帳はもうあるよ
            </p>
            <a
              href={`${window.location.pathname}?profile=${dupProfile.id}`}
              style={{ color: "#14588C", fontWeight: 700, fontSize: 13.5, textDecoration: "underline" }}
            >
              「{dupProfile.name}」のスタンプ帳を開く
            </a>
          </div>
        )}

        <button
          onClick={handleSaveClick}
          disabled={!canSave || checking}
          style={{
            width: "100%",
            padding: "15px 0",
            borderRadius: 16,
            border: "none",
            background: canSave ? "linear-gradient(135deg,#FFB6C9,#F4C95D)" : "#e5edf1",
            color: canSave ? "#fff" : "#aab8c0",
            fontWeight: 900,
            fontSize: 17,
            cursor: canSave ? "pointer" : "default",
            fontFamily: "inherit",
          }}
        >
          {checking ? "確認しています…" : isNew ? "スタンプ帳をはじめる" : "保存する"}
        </button>

        {onRequestDelete && (
          <button
            onClick={onRequestDelete}
            style={{
              width: "100%",
              padding: "13px 0",
              borderRadius: 16,
              border: "2px solid #FBD4DB",
              background: "#fff",
              color: "#E0526B",
              fontWeight: 700,
              fontSize: 15,
              cursor: "pointer",
              fontFamily: "inherit",
              marginTop: 14,
            }}
          >
            🗑 このスタンプ帳を削除する
          </button>
        )}
      </div>
    </div>
  );
}

function RewardsEditor({ rewards, onSave, onCancel }) {
  const [list, setList] = useState(rewards.length ? rewards : []);

  function addReward() {
    setList((prev) => [...prev, { id: generateScheduleId(6), name: "", cost: 10 }]);
  }
  function update(id, patch) {
    setList((prev) => prev.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  }
  function remove(id) {
    setList((prev) => prev.filter((r) => r.id !== id));
  }
  function moveUp(index) {
    if (index <= 0) return;
    setList((prev) => {
      const next = [...prev];
      [next[index - 1], next[index]] = [next[index], next[index - 1]];
      return next;
    });
  }
  function moveDown(index) {
    setList((prev) => {
      if (index >= prev.length - 1) return prev;
      const next = [...prev];
      [next[index], next[index + 1]] = [next[index + 1], next[index]];
      return next;
    });
  }

  return (
    <div style={{ minHeight: "100vh", background: bg, padding: "28px 16px", display: "flex", justifyContent: "center" }}>
      <div style={{ background: "linear-gradient(180deg,#FFFBF3,#FFF7EC)", borderRadius: 24, padding: 26, maxWidth: 420, width: "100%", height: "fit-content", boxShadow: "0 20px 50px rgba(11,61,98,0.35)" }}>
        <button onClick={onCancel} style={{ background: "none", border: "none", color: "#14588C", fontWeight: 700, marginBottom: 10, cursor: "pointer", fontSize: 15, fontFamily: "inherit" }}>
          ← もどる
        </button>
        <h1 style={{ fontFamily: "'Kaisei Decol', serif", fontSize: 24, color: "#0B3D62", margin: "0 0 16px" }}>景品リストを編集</h1>

        <div style={{ display: "flex", flexDirection: "column", gap: 12, marginBottom: 16 }}>
          {list.map((r, i) => (
            <div key={r.id} style={{ background: "#fff", border: "2px solid #EAF7FB", borderRadius: 14, padding: 12, display: "flex", gap: 8, alignItems: "center" }}>
              <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                <button
                  onClick={() => moveUp(i)}
                  disabled={i === 0}
                  aria-label="上に動かす"
                  style={{
                    border: "none",
                    background: "none",
                    color: i === 0 ? "#d5e2e8" : "#14588C",
                    cursor: i === 0 ? "default" : "pointer",
                    fontSize: 13,
                    lineHeight: 1,
                    padding: 2,
                  }}
                >
                  ▲
                </button>
                <button
                  onClick={() => moveDown(i)}
                  disabled={i === list.length - 1}
                  aria-label="下に動かす"
                  style={{
                    border: "none",
                    background: "none",
                    color: i === list.length - 1 ? "#d5e2e8" : "#14588C",
                    cursor: i === list.length - 1 ? "default" : "pointer",
                    fontSize: 13,
                    lineHeight: 1,
                    padding: 2,
                  }}
                >
                  ▼
                </button>
              </div>
              <input
                value={r.name}
                onChange={(e) => update(r.id, { name: e.target.value })}
                placeholder="景品名（例：ガチャ1回）"
                style={{ flex: 1, border: "none", borderBottom: "2px solid #EAF7FB", padding: "6px 2px", fontSize: 15, fontFamily: "inherit", outline: "none" }}
              />
              <input
                type="number"
                min={1}
                value={r.cost}
                onChange={(e) => update(r.id, { cost: Math.max(1, Number(e.target.value) || 1) })}
                style={{ width: 60, padding: "6px 6px", borderRadius: 8, border: "2px solid #BFE3F0", fontSize: 14, textAlign: "center", fontFamily: "inherit" }}
              />
              <span style={{ fontSize: 13, color: "#7c98aa" }}>個</span>
              <button onClick={() => remove(r.id)} style={{ border: "none", background: "rgba(224,82,107,0.12)", color: "#E0526B", borderRadius: "50%", width: 28, height: 28, cursor: "pointer", fontSize: 14 }}>
                ×
              </button>
            </div>
          ))}
        </div>

        <button
          onClick={addReward}
          style={{ display: "block", width: "100%", padding: "12px 0", borderRadius: 14, border: "none", background: "#14588C", color: "#fff", fontWeight: 700, cursor: "pointer", fontFamily: "inherit", marginBottom: 16 }}
        >
          ＋ 景品を追加
        </button>

        <button
          onClick={() => onSave(list.filter((r) => r.name.trim()))}
          style={{ width: "100%", padding: "15px 0", borderRadius: 16, border: "none", background: "linear-gradient(135deg,#FFB6C9,#F4C95D)", color: "#fff", fontWeight: 900, fontSize: 17, cursor: "pointer", fontFamily: "inherit" }}
        >
          保存する
        </button>
      </div>
    </div>
  );
}
