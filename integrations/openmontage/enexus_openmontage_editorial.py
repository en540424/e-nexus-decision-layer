"""OpenMontage -> Common Decision Gateway の editorial-choice 受け手（2026-12-18・MA-29 Gate 10 × MA-30）。

OpenMontage が手元で絞った最大3つの演出候補（効果・制作方法）について、そのショットに使うものの推薦を受ける。

    OpenMontage（候補の手元 ID と種類・ショットの条件）
      -> この受け手（候補を option_a〜c の slot に置き、手元 ID は手元に残す・Gateway を呼ぶ）
      -> Common Decision Gateway（local CLI・DEV）-> Rules First -> 外部判断 -> Human
      -> この受け手（slot を同じ候補集合の手元 ID へ戻す。渡していない slot・低い確信・取得できない判定は Human へ）

絶対に守ること:
    - 判断ロジックを持たない（schema / rules / Decision Engine が持つ）。ここは候補の受け渡しと照合だけ
    - どの結果も編集・公開・ネットワーク・支出の許可ではない。推薦を当てはめるかは OpenMontage の既存の工程が決める
    - Gateway へ送るのは、ショットの条件（求める役割と雰囲気・背景の明るさ・縦か横かなど）と、候補の種類・状態・条件・文字欄の数・画面を覆う範囲・条件を満たせるか・見た目の分類だけ。
      どれも固定の値で、自由文の欄は無い。手元 ID・素材名・ファイル名・保存パス・映像は送らない
    - OpenMontage（AGPL-3.0）のコードを import しない。stdlib と同じ場所の paid-generation-gate 受け手の transport だけを使う

CLI:
    python enexus_openmontage_editorial.py < shot.json          # interpretation を JSON で出力
    python enexus_openmontage_editorial.py --json < shot.json   # envelope も含める
"""
from __future__ import annotations

import hashlib
import json
import sys

import enexus_openmontage_decision as transport

DECISION_TYPE = "editorial-choice"
SLOTS = ("option_a", "option_b", "option_c")
SHOT_ROLES = ("hook", "proof", "reveal", "transition", "brand")
VIEWER_EFFECTS = ("joy", "trust", "clarity", "anticipation", "calm")
SOURCE_QUALITY = ("viable", "replace", "uncertain")
READABILITY = ("protected", "keep-source-clear", "uncertain")
RIGHTS = ("checked", "unknown", "restricted")
BACKGROUND_BRIGHTNESS = ("light", "dark", "mixed", "uncertain")
SHOT_ORIENTATIONS = ("wide", "tall", "uncertain")
CREDIT_STATES = ("local-only", "existing-pool-quoted", "unconfirmed", "outside-limit")
OPTION_KINDS = ("recorded-proof", "readable-type-proof", "information-motion-proof", "local-3d-proof",
                "transition-preview", "atmosphere-preview", "contracted-generation-proposal")
OPTION_STATES = ("usable", "conditional", "not-checked")
OPTION_BACKGROUNDS = ("suits-light", "suits-dark", "suits-either", "unknown")
OPTION_CONDITIONS = ("latin-lettering-only", "lettering-cannot-be-changed", "very-short-text-only", "picture-or-text-must-be-supplied",
                     "character-art-must-be-replaced", "second-footage-required", "some-controls-must-stay-as-is",
                     "controls-must-be-tuned-to-the-shot", "spare-frames-required-around-the-cut",
                     "starts-one-frame-early-under-previous-clip", "fixed-import-setting",
                     "dark-background-only", "scaled-up-in-tall-frame")
ROLES = (
    "title", "opening", "ending", "heading", "caption", "subtitle", "name-and-title", "speech-balloon", "emphasis",
    "number-or-result", "information-layout", "diagram", "steps", "comparison", "split-screen", "quiz-or-question",
    "warning-note", "ui-display", "feature-introduction", "product-entrance", "person-introduction", "brand-display",
    "background", "frame", "decoration", "celebration", "weather", "scene-transition", "zoom-or-focus",
    "background-removal", "hook")
MOODS = (
    "simple", "stylish", "pop", "dynamic", "technology", "near-future", "fun", "cute", "handmade", "gorgeous",
    "retro", "luxury", "tense", "calm", "trustworthy", "weighty", "dreamlike", "game-like", "japanese-traditional",
    "cinematic", "refreshing", "seasonal", "dark-backdrop", "depends-on-footage")
COLOURS = (
    "gold", "silver", "white", "black", "grey", "red", "orange", "yellow", "green", "light-blue", "blue", "purple",
    "pink", "brown", "multicolour", "depends-on-footage", "unspecified")
MOTIONS = ("none", "small", "medium", "large", "not-measured")
TEXT_FIELDS = ("none", "one", "two", "three-or-more", "unknown")
COVERAGES = ("full-screen", "partial", "unknown")
CONDITIONS_MET = ("no-conditions", "all-met", "some-unmet", "unknown")
DETAILS = ("state", "background", "conditions", "roles", "moods", "colours", "motion", "text_fields", "coverage", "conditions_met")
# 決まらない・分からない値は、そのまま Human へ上がる側の値に倒す（Rules First が review を返す）
UNSURE = {"background_brightness": "uncertain", "shot_orientation": "uncertain", "source_quality": "uncertain", "readability": "uncertain", "rights": "unknown", "candidate_credit_state": "unconfirmed"}
ENUMS = {"shot_role": SHOT_ROLES, "viewer_effect": VIEWER_EFFECTS, "wanted_role": ROLES, "wanted_mood": (None, *MOODS),
         "background_brightness": BACKGROUND_BRIGHTNESS, "shot_orientation": SHOT_ORIENTATIONS,
         "source_quality": SOURCE_QUALITY,
         "readability": READABILITY, "rights": RIGHTS, "candidate_credit_state": CREDIT_STATES}


class ShotError(ValueError):
    """候補や条件が型に合わない。呼ぶ側の誤りなので Gateway を呼ばずに止める。"""


def _candidate_details(c):
    """候補の状態・合う背景・条件・見た目の分類。条件を落として「使える」に見せることが無いように、食い違いは止める。"""
    state = c.get("state", "not-checked")
    background = c.get("background", "unknown")
    conditions = c.get("conditions", [])
    if state not in OPTION_STATES:
        raise ShotError(f"unknown candidate state: {state!r}")
    if background not in OPTION_BACKGROUNDS:
        raise ShotError(f"unknown candidate background: {background!r}")
    motion = c.get("motion", "not-measured")
    if motion not in MOTIONS:
        raise ShotError(f"unknown candidate motion: {motion!r}")
    text_fields = c.get("text_fields", "unknown")
    coverage = c.get("coverage", "unknown")
    if text_fields not in TEXT_FIELDS:
        raise ShotError(f"unknown candidate text_fields: {text_fields!r}")
    if coverage not in COVERAGES:
        raise ShotError(f"unknown candidate coverage: {coverage!r}")
    lists = {"conditions": (conditions, OPTION_CONDITIONS), "roles": (c.get("roles", []), ROLES),
             "moods": (c.get("moods", []), MOODS), "colours": (c.get("colours", ["unspecified"]), COLOURS)}
    for name, (values, allowed) in lists.items():
        if not isinstance(values, list) or any(x not in allowed for x in values):
            raise ShotError(f"{name} must be a list of {allowed}")
    if (state == "conditional") != bool(conditions) and state != "not-checked":
        raise ShotError("a conditional candidate needs its conditions, and a usable one has none")
    # 条件を満たせるか：条件が無いのに「満たせない」、条件があるのに「条件なし」と言う食い違いは止める（条件を落として使えるように見せない）
    conditions_met = c.get("conditions_met", "unknown" if conditions else "no-conditions")
    if conditions_met not in CONDITIONS_MET:
        raise ShotError(f"unknown candidate conditions_met: {conditions_met!r}")
    if (conditions_met == "no-conditions") != (not conditions):
        raise ShotError("conditions_met is no-conditions exactly when the candidate has no conditions")
    return {"state": state, "background": background, "motion": motion, "text_fields": text_fields, "coverage": coverage,
            "conditions_met": conditions_met, **{name: list(v) for name, (v, _) in lists.items()}}


def candidate_set_digest(candidates):
    """候補集合（手元 ID と種類と順序）の指紋。推薦を当てはめる時に、同じ集合かを照合するのに使う。"""
    text = "\n".join(f"{c['id']}\t{c['kind']}" for c in candidates)
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def build_editorial_choice_request(shot):
    """shot -> (request, slot_map, digest)。slot_map は slot -> 手元 ID で、Gateway へは送らない。"""
    if not isinstance(shot, dict):
        raise ShotError("shot must be an object")
    candidates = shot.get("candidates")
    if not isinstance(candidates, list) or len(candidates) > len(SLOTS):
        # 無い・綴り違い・リストでない候補を「候補0」とみなすと、keep-source が自動で返ってしまう
        raise ShotError("candidates must be given as a list of at most three ([] for none)")
    seen = set()
    for c in candidates:
        if not isinstance(c, dict) or not isinstance(c.get("id"), str) or not transport._ID_PATTERN.match(c["id"]):
            raise ShotError("each candidate needs a local id ([A-Za-z0-9._:-], up to 128)")
        if c.get("kind") not in OPTION_KINDS:
            raise ShotError(f"unknown candidate kind: {c.get('kind')!r}")
        if c["id"] in seen:
            raise ShotError(f"duplicate candidate id: {c['id']}")
        seen.add(c["id"])
    details = [_candidate_details(c) for c in candidates]
    data = {}
    for field, allowed in ENUMS.items():
        value = shot.get(field)
        if value not in allowed:
            if field not in UNSURE:
                raise ShotError(f"{field} must be one of {allowed}")
            value = UNSURE[field]
        data[field] = value
    slot_map = {slot: c["id"] for slot, c in zip(SLOTS, candidates)}
    data["option_count"] = len(candidates)
    for i, slot in enumerate(SLOTS):
        data[slot] = candidates[i]["kind"] if i < len(candidates) else None
        for name in DETAILS:
            data[f"{slot}_{name}"] = details[i][name] if i < len(candidates) else None
    request = {"decision_type": DECISION_TYPE, "application_id": transport.APPLICATION_ID,
               "project_id": transport.PROJECT_ID, "input": data}
    return request, slot_map, candidate_set_digest(candidates)


ACTIONS = {
    "apply-candidate": "推薦された候補を短尺で試す候補にする（当てはめと検品は OpenMontage の既存の工程。公開・支出の許可ではない）",
    "keep-source": "演出を足さず、元素材をそのまま見せる候補",
    "replace-source": "元素材ではショットが成り立たない。素材の差し替えを検討する（支出が伴うなら既存の個別ゲートを通る）",
    "human-review": "Human が決める（判定が取れない・権利やクレジットが不明・確信が低い・渡していない候補を選んだ）",
}


def model_own_answer(decision, slot_map):
    """The deciding model's own answer (the attempt in the trace that returned selection probabilities), kept even when the
    decision went to the Human (2026-12-22).

    decision.confidence is the value of the LAST step: when the chain escalates, that is the human step and 0. The model's own
    confidence (its answer.confidence, unchanged) and the option with the highest share live only in its attempt of the trace,
    so they are read here and the slot is mapped back to the local id. Record only: action, human_check and the tier are not
    changed by it. No such attempt -> None.
    """
    trace = (decision.get("fallback") or {}).get("trace") if isinstance(decision.get("fallback"), dict) else None
    def shares(t):
        return ((t.get("evidence") or {}).get("probabilities") or {}).get("selection") if isinstance(t.get("evidence"), dict) else None
    attempt = next((t for t in (trace or []) if isinstance(t, dict) and t.get("status") == "ok" and isinstance(shares(t), dict)), None)
    if attempt is None:
        return {"model_confidence": None, "model_tier": None, "model_top": None, "model_top_share": None}
    numeric = {k: v for k, v in shares(attempt).items() if isinstance(v, (int, float)) and not isinstance(v, bool)}
    top, share = None, None
    if numeric:
        share = max(numeric.values())
        tied = [k for k, v in numeric.items() if v == share]
        if len(tied) == 1:   # a tie names nobody (never broken by the slot order)
            key = tied[0]
            top = (slot_map.get(key) if key in SLOTS else key)   # an unsupplied slot -> None
    confidence = attempt.get("confidence")
    return {"model_confidence": confidence if isinstance(confidence, (int, float)) and not isinstance(confidence, bool) else None,
            "model_tier": attempt.get("tier"), "model_top": top, "model_top_share": share}


def interpret(envelope, slot_map, digest=None):
    """envelope + slot_map -> OpenMontage が読む最小の形。承認・実行を意味するキーは持たない。
    model_confidence・model_top は判定した model 自身の答えの記録で、action・human_check は変えない（model_own_answer）。"""
    base = {"decision_type": DECISION_TYPE, "proceed_automatically": False, "candidate_set_sha256": digest,
            "grants": "none: not an edit, publish, network or spend permission"}

    def human(status, reason, **extra):
        return {**base, "status": status, "action": "human-review", "next_step": ACTIONS["human-review"],
                "candidate_id": None, "human_check": True, "reason": reason, **extra}

    if not isinstance(envelope, dict) or envelope.get("ok") is not True or not isinstance(envelope.get("decision"), dict):
        env = envelope if isinstance(envelope, dict) else {}
        return human("unavailable", (env.get("error") or {}).get("code", "GATEWAY_UNAVAILABLE"),
                     failure_policy=(env.get("failure") or {}).get("policy", "human-required"))
    d = envelope["decision"]
    o = d.get("outcome") if isinstance(d.get("outcome"), dict) else {}
    meta = {"selection": o.get("selection"), "tier": d.get("tier"), "resolved_by": d.get("resolved_by"),
            "request_id": envelope.get("request_id"), "environment": (envelope.get("gateway") or {}).get("environment"),
            **model_own_answer(d, slot_map)}
    selection = o.get("selection")
    if not isinstance(selection, str):
        selection = None
    if d.get("decision_type") not in (None, DECISION_TYPE):
        return human("decided", "WRONG_DECISION_TYPE", **meta)
    if o.get("escalated") is True:
        return human("decided", "ESCALATED", **meta)
    if selection in SLOTS and selection not in slot_map:
        return human("decided", "SLOT_NOT_SUPPLIED", **meta)
    action = {"none": "keep-source", "replace_source": "replace-source"}.get(selection)
    if selection in slot_map:
        action = "apply-candidate"
    if action is None:
        return human("decided", "REVIEW" if selection == "review" else "UNKNOWN_SELECTION", **meta)
    if d.get("tier") != "auto" or (d.get("human_gate") or {}).get("required") is True or o.get("human_review_required") is True:
        return human("decided", "LOW_CONFIDENCE_OR_HUMAN_GATE", **meta)
    return {**base, "status": "decided", "action": action, "next_step": ACTIONS[action],
            "candidate_id": slot_map.get(selection), "human_check": False, "reason": None, **meta}


def decide(shot, env=None, **kwargs):
    """1 ショットを判定する。戻り値 (interpretation, envelope)。型に合わない shot は ShotError。"""
    request, slot_map, digest = build_editorial_choice_request(shot)
    envelope = transport.call_gateway(request, env=env, **kwargs)
    return interpret(envelope, slot_map, digest), envelope


def emit(value):
    sys.stdout.buffer.write((json.dumps(value, ensure_ascii=False, indent=1) + "\n").encode("utf-8"))


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    try:
        shot = json.loads(sys.stdin.buffer.read().decode("utf-8"))
        interpretation, envelope = decide(shot)
    except ValueError as error:  # ShotError と JSON の誤り
        emit({"decision_type": DECISION_TYPE, "status": "invalid", "error": str(error)[:200]})
        return 2
    out = {"interpretation": interpretation, "envelope": envelope} if "--json" in argv else interpretation
    emit(out)
    return 0


if __name__ == "__main__":
    sys.exit(main())
