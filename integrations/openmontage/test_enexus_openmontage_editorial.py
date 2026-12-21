"""editorial-choice 受け手のテスト（stdlib unittest。npm test とは別に実行する）。

    python -m unittest discover -s integrations/openmontage -p "test_*.py"

- request builder：Gateway へ手元 ID・パス・ファイル名を送らない。候補は最大3つ・種類は固定・重複しない
- interpret：slot を同じ候補集合の手元 ID へ戻す。渡していない slot・review・低い確信・取得できない判定は Human
- 実 Gateway CLI との往復（ネットワーク無し・usage は tmp）
"""
import json
import os
import re
import subprocess
import tempfile
import unittest
from pathlib import Path

import enexus_openmontage_editorial as ed

REPO = Path(__file__).resolve().parents[2]

SHOT = {"wanted_role": "decoration", "wanted_mood": "gorgeous", "background_brightness": "dark", "shot_orientation": "wide", "shot_role": "proof", "viewer_effect": "clarity", "source_quality": "viable", "readability": "protected",
        "rights": "checked", "candidate_credit_state": "local-only",
        "candidates": [{"id": "vp:essential-overlays-570e64ed1c5a6b19", "kind": "transition-preview",
                        "state": "usable", "background": "suits-dark", "conditions": [],
                        "roles": ["decoration"], "moods": ["gorgeous"], "colours": ["gold"], "motion": "large",
                        "text_fields": "none", "coverage": "full-screen", "conditions_met": "no-conditions"},
                       {"id": "om:title-card-07", "kind": "readable-type-proof",
                        "state": "conditional", "background": "suits-either", "conditions": ["latin-lettering-only"],
                        "roles": ["title"], "moods": ["luxury"], "colours": ["silver"], "motion": "small",
                        "text_fields": "two", "coverage": "partial", "conditions_met": "all-met"}]}


def ok_envelope(outcome, tier="auto", **decision):
    return {"contract_version": "1", "ok": True, "request_id": "req_x",
            "decision": {"outcome": outcome, "tier": tier, "confidence": 0.9, "resolved_by": "jev",
                         "human_gate": {"required": tier != "auto"}, **decision},
            "gateway": {"environment": "dev"}}


class RequestBuilderTest(unittest.TestCase):
    def test_slots_carry_kinds_only_and_ids_stay_local(self):
        request, slot_map, digest = ed.build_editorial_choice_request(SHOT)
        self.assertEqual(request["decision_type"], "editorial-choice")
        self.assertEqual(request["input"]["option_count"], 2)
        self.assertEqual(request["input"]["option_a"], "transition-preview")
        self.assertEqual(request["input"]["option_b"], "readable-type-proof")
        self.assertIsNone(request["input"]["option_c"])
        self.assertEqual(slot_map, {"option_a": "vp:essential-overlays-570e64ed1c5a6b19", "option_b": "om:title-card-07"})
        sent = json.dumps(request)
        for c in SHOT["candidates"]:
            self.assertNotIn(c["id"], sent)
        self.assertEqual(len(digest), 64)

    def test_background_state_and_conditions_reach_the_gateway(self):
        data = ed.build_editorial_choice_request(SHOT)[0]["input"]
        self.assertEqual(data["background_brightness"], "dark")
        self.assertEqual((data["option_a_state"], data["option_a_background"], data["option_a_conditions"]), ("usable", "suits-dark", []))
        self.assertEqual((data["option_b_state"], data["option_b_conditions"]), ("conditional", ["latin-lettering-only"]))
        self.assertEqual((data["wanted_role"], data["wanted_mood"]), ("decoration", "gorgeous"))
        self.assertEqual([data[f"option_b_{n}"] for n in ("roles", "moods", "colours", "motion")], [["title"], ["luxury"], ["silver"], "small"])
        self.assertEqual([data[f"option_c_{n}"] for n in ed.DETAILS], [None] * len(ed.DETAILS))
        bare = {"id": "a", "kind": "recorded-proof"}
        data = ed.build_editorial_choice_request({**SHOT, "background_brightness": None, "candidates": [bare]})[0]["input"]
        self.assertEqual((data["background_brightness"], data["option_a_state"], data["option_a_background"]), ("uncertain", "not-checked", "unknown"))

    def test_orientation_and_the_new_per_option_values_reach_the_gateway(self):
        data = ed.build_editorial_choice_request({**SHOT, "shot_orientation": "tall"})[0]["input"]
        self.assertEqual(data["shot_orientation"], "tall")
        self.assertEqual([data[f"option_a_{n}"] for n in ("text_fields", "coverage", "conditions_met")], ["none", "full-screen", "no-conditions"])
        self.assertEqual([data[f"option_b_{n}"] for n in ("text_fields", "coverage", "conditions_met")], ["two", "partial", "all-met"])
        self.assertEqual([data[f"option_c_{n}"] for n in ("text_fields", "coverage", "conditions_met")], [None] * 3)
        # 渡されなかった値は「分からない」へ倒す（条件のある候補は conditions_met も unknown）
        bare = {"id": "a", "kind": "recorded-proof"}
        cond = {"id": "b", "kind": "recorded-proof", "state": "conditional", "conditions": ["dark-background-only", "scaled-up-in-tall-frame"]}
        data = ed.build_editorial_choice_request({**{k: v for k, v in SHOT.items() if k != "shot_orientation"}, "candidates": [bare, cond]})[0]["input"]
        self.assertEqual(data["shot_orientation"], "uncertain")
        self.assertEqual([data[f"option_a_{n}"] for n in ("text_fields", "coverage", "conditions_met")], ["unknown", "unknown", "no-conditions"])
        self.assertEqual((data["option_b_conditions_met"], data["option_b_conditions"]), ("unknown", ["dark-background-only", "scaled-up-in-tall-frame"]))
        self.assertEqual(ed.build_editorial_choice_request({**SHOT, "shot_orientation": "sideways"})[0]["input"]["shot_orientation"], "uncertain")

    def test_bad_new_values_stop_before_the_gateway(self):
        first, second = SHOT["candidates"]
        for changed in ({**second, "text_fields": 2}, {**second, "text_fields": "many"}, {**second, "coverage": "全面"}, {**second, "coverage": None},
                        {**second, "conditions_met": "yes"}, {**second, "conditions_met": "no-conditions"},  # 条件があるのに「条件なし」
                        {**second, "state": "usable", "conditions": [], "conditions_met": "all-met"},       # 条件が無いのに「満たす」
                        {**second, "conditions": ["dark-background-only-ish"]}):
            with self.assertRaises(ed.ShotError, msg=json.dumps(changed)):
                ed.build_editorial_choice_request({**SHOT, "candidates": [first, changed]})

    def test_a_lost_or_unknown_condition_stops_before_the_gateway(self):
        first, second = SHOT["candidates"]
        for changed in ({**second, "conditions": [], "conditions_met": "no-conditions"}, {**second, "state": "usable"}, {**second, "conditions": ["英字専用"]},
                        {**second, "conditions": "latin-lettering-only"}, {**second, "state": "使える"}, {**second, "background": "dark"},
                        {**second, "roles": "title"}, {**second, "moods": ["Flash_A.mov"]}, {**second, "colours": None}, {**second, "motion": "大"}):
            with self.assertRaises(ed.ShotError, msg=json.dumps(changed)):
                ed.build_editorial_choice_request({**SHOT, "candidates": [first, changed]})
        for wanted in ({"wanted_role": None}, {"wanted_role": "夜の神輿に光を重ねる"}, {"wanted_mood": "someone@example.com"}):
            with self.assertRaises(ed.ShotError, msg=repr(wanted)):
                ed.build_editorial_choice_request({**SHOT, **wanted})

    def test_fixed_values_are_the_same_as_the_gateway_schema_and_no_free_text_is_accepted(self):
        props = json.loads((REPO / "schemas/openmontage/editorial-choice.schema.json").read_text(encoding="utf-8"))["properties"]["input"]["properties"]
        for field, allowed in ed.ENUMS.items():
            self.assertEqual(set(props[field]["enum"]), set(allowed), field)
        for name, allowed in {"conditions": ed.OPTION_CONDITIONS, "roles": ed.ROLES, "moods": ed.MOODS, "colours": ed.COLOURS}.items():
            self.assertEqual(props[f"option_a_{name}"]["items"]["enum"], list(allowed), name)
        for name, allowed in {"state": ed.OPTION_STATES, "background": ed.OPTION_BACKGROUNDS, "motion": ed.MOTIONS, "text_fields": ed.TEXT_FIELDS,
                              "coverage": ed.COVERAGES, "conditions_met": ed.CONDITIONS_MET}.items():
            self.assertEqual(props[f"option_a_{name}"]["enum"], [None, *allowed], name)
        self.assertEqual(props["shot_orientation"]["enum"], list(ed.SHOT_ORIENTATIONS))
        for slot in ("option_b", "option_c"):  # 3つの slot は同じ一覧
            for name in ed.DETAILS:
                self.assertEqual(props[f"{slot}_{name}"], props[f"option_a_{name}"], f"{slot}_{name}")
        self.assertEqual(set(props["option_a_conditions"]["items"]["x-enum-descriptions"]), set(ed.OPTION_CONDITIONS))
        required = json.loads((REPO / "schemas/openmontage/editorial-choice.schema.json").read_text(encoding="utf-8"))["properties"]["input"]["required"]
        for field in ("shot_orientation", *(f"{slot}_{name}" for slot in ed.SLOTS for name in ed.DETAILS)):
            self.assertIn(field, required, field)
        for field, prop in props.items():
            self.assertTrue(field == "option_count" or "enum" in prop or "enum" in prop.get("items", {}), f"{field} accepts free text")

    def test_unsure_conditions_fall_to_the_review_side(self):
        request, _, _ = ed.build_editorial_choice_request({**SHOT, "rights": None, "readability": "maybe", "candidate_credit_state": 3})
        self.assertEqual(request["input"]["rights"], "unknown")
        self.assertEqual(request["input"]["readability"], "uncertain")
        self.assertEqual(request["input"]["candidate_credit_state"], "unconfirmed")

    def test_bad_shots_stop_before_the_gateway(self):
        bad = [
            {**SHOT, "candidates": SHOT["candidates"] * 2},
            {**SHOT, "candidates": [{"id": "C:/Users/x/Flash_A.mov", "kind": "transition-preview"}]},
            {**SHOT, "candidates": [{"id": "a", "kind": "Flash_A.mov"}]},
            {**SHOT, "candidates": [{"id": "a", "kind": "transition-preview"}, {"id": "a", "kind": "atmosphere-preview"}]},
            {**SHOT, "shot_role": "ending"},
            {k: v for k, v in SHOT.items() if k != "candidates"},
            {**{k: v for k, v in SHOT.items() if k != "candidates"}, "candidate": SHOT["candidates"]},
            {**SHOT, "candidates": {}},
            {**SHOT, "candidates": None},
            {**SHOT, "candidates": ""},
            [],
        ]
        for shot in bad:
            with self.assertRaises(ed.ShotError, msg=json.dumps(shot)[:120]):
                ed.build_editorial_choice_request(shot)

    def test_digest_changes_when_the_set_or_order_changes(self):
        _, _, d1 = ed.build_editorial_choice_request(SHOT)
        _, _, d2 = ed.build_editorial_choice_request({**SHOT, "candidates": list(reversed(SHOT["candidates"]))})
        self.assertNotEqual(d1, d2)


class InterpretTest(unittest.TestCase):
    SLOT_MAP = {"option_a": "vp:a", "option_b": "om:b"}

    def assert_never_approval(self, i):
        self.assertIs(i["proceed_automatically"], False)
        for k in i:
            self.assertIsNone(re.search(r"approv|authori|allow|execute|run_|publish", k), k)

    def test_supplied_slot_maps_back_to_the_local_id(self):
        i = ed.interpret(ok_envelope({"selection": "option_b", "human_review_required": False}), self.SLOT_MAP, "d" * 64)
        self.assertEqual(i["action"], "apply-candidate")
        self.assertEqual(i["candidate_id"], "om:b")
        self.assertEqual(i["candidate_set_sha256"], "d" * 64)
        self.assertIs(i["human_check"], False)
        self.assert_never_approval(i)

    def test_keep_and_replace_source(self):
        keep = ed.interpret(ok_envelope({"selection": "none", "human_review_required": False}, resolved_by="rules"), self.SLOT_MAP)
        self.assertEqual((keep["action"], keep["candidate_id"]), ("keep-source", None))
        rep = ed.interpret(ok_envelope({"selection": "replace_source", "human_review_required": False}), self.SLOT_MAP)
        self.assertEqual(rep["action"], "replace-source")
        self.assert_never_approval(rep)

    def test_everything_uncertain_goes_to_human(self):
        cases = {
            "SLOT_NOT_SUPPLIED": ok_envelope({"selection": "option_c", "human_review_required": False}),
            "REVIEW": ok_envelope({"selection": "review", "human_review_required": True}),
            "UNKNOWN_SELECTION": ok_envelope({"selection": "option_z", "human_review_required": False}),
            "LOW_CONFIDENCE_OR_HUMAN_GATE": ok_envelope({"selection": "option_a", "human_review_required": False}, tier="review"),
            "ESCALATED": ok_envelope({"escalated": True}, tier="human"),
            "WRONG_DECISION_TYPE": ok_envelope({"selection": "option_a", "human_review_required": False}, decision_type="paid-generation-gate"),
        }
        for reason, envelope in cases.items():
            i = ed.interpret(envelope, self.SLOT_MAP)
            self.assertEqual((i["action"], i["reason"], i["candidate_id"], i["human_check"]), ("human-review", reason, None, True), reason)
            self.assert_never_approval(i)
        # option_a を確信して選んでも、human_review_required が立っていれば Human
        flagged = ed.interpret(ok_envelope({"selection": "option_a", "human_review_required": True}), self.SLOT_MAP)
        self.assertEqual(flagged["action"], "human-review")
        # tier が auto で印も立っていなくても、human_gate が Human を求めていれば Human（tier と human_gate は別々に見る）
        gated = ed.interpret(ok_envelope({"selection": "option_a", "human_review_required": False}, human_gate={"required": True}), self.SLOT_MAP)
        self.assertEqual((gated["action"], gated["reason"], gated["candidate_id"]), ("human-review", "LOW_CONFIDENCE_OR_HUMAN_GATE", None))
        self.assert_never_approval(gated)
        for odd in (["option_a"], {"slot": "option_a"}, 1):
            i = ed.interpret(ok_envelope({"selection": odd, "human_review_required": False}), self.SLOT_MAP)
            self.assertEqual((i["action"], i["reason"]), ("human-review", "UNKNOWN_SELECTION"), repr(odd))
        for envelope in (None, {"ok": True, "decision": None}, {"ok": False, "error": {"code": "GATEWAY_TIMEOUT"}}):
            i = ed.interpret(envelope, self.SLOT_MAP)
            self.assertEqual((i["status"], i["action"]), ("unavailable", "human-review"))

    def test_adapter_source_has_no_engine_specific_names_and_no_openmontage_import(self):
        src = Path(ed.__file__).read_text(encoding="utf-8")
        self.assertIsNone(re.search(r"JEV_|AI_GATEWAY_|typesafe|vercel", src, re.I))
        self.assertIsNone(re.search(r"^\s*(from|import)\s+(tools|lib)\b", src, re.M))


class RealGatewayRoundTripTest(unittest.TestCase):
    def env(self):
        usage = Path(tempfile.mkdtemp(prefix="edl-om-ed-")) / "usage.jsonl"
        env = {k: os.environ[k] for k in ("PATH", "Path", "SystemRoot") if k in os.environ}
        env.update({"EDL_HOME": str(REPO), "EDL_USAGE_PATH": str(usage)})
        return env, usage

    def test_rules_hold_unclear_rights_without_network(self):
        env, usage = self.env()
        i, envelope = ed.decide({**SHOT, "rights": "unknown"}, env=env)
        self.assertIs(envelope["ok"], True, json.dumps(envelope.get("error")))
        self.assertEqual(envelope["decision"]["resolved_by"], "rules")
        self.assertEqual((i["selection"], i["action"]), ("review", "human-review"))
        row = json.loads(usage.read_text(encoding="utf-8").strip().splitlines()[-1])
        self.assertEqual(row["application_id"], "openmontage")

    def test_unknown_background_is_held_without_network(self):
        env, _ = self.env()
        i, envelope = ed.decide({**SHOT, "background_brightness": None}, env=env)
        self.assertEqual(envelope["decision"]["resolved_by"], "rules")
        self.assertEqual(i["action"], "human-review")

    def test_keep_source_clear_is_decided_by_rules(self):
        env, _ = self.env()
        i, _ = ed.decide({**SHOT, "readability": "keep-source-clear"}, env=env)
        self.assertEqual((i["selection"], i["action"], i["human_check"]), ("none", "keep-source", False))

    def test_ordinary_shot_without_network_goes_to_human(self):
        env, _ = self.env()
        i, envelope = ed.decide(SHOT, env=env)
        self.assertIs(envelope["ok"], True)
        self.assertEqual(i["action"], "human-review")
        self.assertIsNone(i["candidate_id"])
        trace = envelope["decision"]["fallback"]["trace"]
        self.assertFalse(any(t.get("networked") for t in trace))

    def test_explicit_empty_candidates_still_keep_source(self):
        env, _ = self.env()
        i, _ = ed.decide({**SHOT, "candidates": []}, env=env)
        self.assertEqual(i["action"], "keep-source")

    def test_contracted_proposal_said_to_be_local_only_is_held(self):
        env, _ = self.env()
        shot = {**SHOT, "candidates": [{"id": "gen:runway-01", "kind": "contracted-generation-proposal"}]}
        i, envelope = ed.decide(shot, env=env)
        self.assertEqual(envelope["decision"]["resolved_by"], "rules")
        self.assertEqual(i["action"], "human-review")

    def test_cli_entrypoint(self):
        env, _ = self.env()
        p = subprocess.run([os.sys.executable, ed.__file__], input=json.dumps({**SHOT, "rights": "restricted"}).encode("utf-8"),
                           capture_output=True, env=env, timeout=60, cwd=str(Path(ed.__file__).parent))
        self.assertEqual(p.returncode, 0, p.stderr.decode("utf-8", "replace")[-300:])
        self.assertEqual(json.loads(p.stdout.decode("utf-8"))["action"], "human-review")
        bad = subprocess.run([os.sys.executable, ed.__file__], input=b'{"candidates": [{"id": "a", "kind": "x"}]}',
                             capture_output=True, env=env, timeout=60, cwd=str(Path(ed.__file__).parent))
        self.assertEqual(bad.returncode, 2)


if __name__ == "__main__":
    unittest.main()
