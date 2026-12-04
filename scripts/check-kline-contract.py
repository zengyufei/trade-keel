#!/usr/bin/env python3
"""行情契约 v0.1 离线校验。

契约唯一事实源：docs/architecture/market-data-contract-v0.1.md。
本脚本按该文档的附录 A 校验 contracts/kline/v0.1/samples/ 下的样本，
覆盖 V1–V8；不启动服务、不联网、不读凭证。

用法：
  python3 scripts/check-kline-contract.py                  # 全量
  python3 scripts/check-kline-contract.py --sample <path>   # 单样本
  python3 scripts/check-kline-contract.py --check-sync      # schema.json 与文档比对
  python3 scripts/check-kline-contract.py --dump-schema     # 从文档重生成 schema.json

退出码：全部符合预期为 0，否则 1。
"""

import argparse
import json
import re
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CONTRACT_MD = ROOT / "docs/architecture/market-data-contract-v0.1.md"
PKG = ROOT / "contracts/kline/v0.1"
SCHEMA_PATH = PKG / "schema.json"
SAMPLES = PKG / "samples"
EXPECTED_PATH = PKG / "expected.json"

BAR_SECONDS = {"5m": 300, "1h": 3600, "4h": 14400, "1d": 86400}
DT_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$")


class Fail(Exception):
    def __init__(self, code, detail):
        super().__init__(f"{code} {detail}")
        self.code = code
        self.detail = detail


def parse_time(value, field="time"):
    if not isinstance(value, str) or not DT_RE.match(value):
        raise Fail("invalid_request", f"invalid_time field={field}")
    return datetime.strptime(value[:19], "%Y-%m-%dT%H:%M:%S").replace(tzinfo=timezone.utc)


def resolve(schema, root):
    seen = 0
    while isinstance(schema, dict) and "$ref" in schema:
        ref = schema["$ref"]
        if not ref.startswith("#/"):
            raise Fail("invalid_request", f"schema ref={ref}")
        node = root
        for part in ref[2:].split("/"):
            node = node[part]
        schema = node
        seen += 1
        if seen > 10:
            raise Fail("invalid_request", f"schema ref={ref}")
    return schema


def check_type(inst, t):
    if t == "null":
        return inst is None
    if t == "object":
        return isinstance(inst, dict)
    if t == "array":
        return isinstance(inst, list)
    if t == "string":
        return isinstance(inst, str)
    if t == "boolean":
        return isinstance(inst, bool)
    if t == "integer":
        return isinstance(inst, int) and not isinstance(inst, bool)
    if t == "number":
        return isinstance(inst, (int, float)) and not isinstance(inst, bool)
    return True


def validate(inst, schema, path, root):
    schema = resolve(schema, root)

    if "type" in schema:
        types = schema["type"] if isinstance(schema["type"], list) else [schema["type"]]
        if not any(check_type(inst, t) for t in types):
            raise Fail("invalid_request", f"type field={path}")

    if "const" in schema and inst != schema["const"]:
        raise Fail("invalid_request", f"const field={path}")

    if "enum" in schema and inst not in schema["enum"]:
        if path.endswith(".bar"):
            raise Fail("unsupported_bar", f"bar_literal value={inst}")
        if path.endswith(".state"):
            raise Fail("invalid_request", f"state_unknown value={inst}")
        if path.endswith(".health"):
            raise Fail("invalid_request", f"health_unknown value={inst}")
        raise Fail("invalid_request", f"enum field={path}")

    if isinstance(inst, str):
        if "minLength" in schema and len(inst) < schema["minLength"]:
            raise Fail("invalid_request", f"min_length field={path}")
        if "pattern" in schema and not re.fullmatch(schema["pattern"], inst):
            raise Fail("invalid_request", f"pattern field={path}")
        if schema.get("format") == "date-time":
            parse_time(inst, path)

    if isinstance(inst, (int, float)) and not isinstance(inst, bool):
        if "minimum" in schema and inst < schema["minimum"]:
            raise Fail("invalid_request", f"minimum field={path}")
        if "maximum" in schema and inst > schema["maximum"]:
            raise Fail("invalid_request", f"maximum field={path}")

    if isinstance(inst, dict):
        for name in schema.get("required", []):
            if name not in inst:
                raise Fail("invalid_request", f"missing_required_field field={name}")
        props = schema.get("properties", {})
        for name, value in inst.items():
            if name in props:
                validate(value, props[name], f"{path}.{name}", root)
            elif schema.get("additionalProperties") is False:
                raise Fail("invalid_request", f"unexpected_field field={name}")

    if isinstance(inst, list):
        item_schema = schema.get("items")
        if item_schema:
            for index, value in enumerate(inst):
                validate(value, item_schema, f"{path}[{index}]", root)


def check_semantics(doc):
    query = doc["query"]
    bar = query["bar"]
    duration = BAR_SECONDS[bar]
    exchange = query["exchange"]
    inst_id = query["instId"]

    # V8 对齐 + V3 close_time 派生
    for c in doc["candles"]:
        open_dt = parse_time(c["open_time"], "open_time")
        close_dt = parse_time(c["close_time"], "close_time")
        if close_dt != open_dt + timedelta(seconds=duration):
            raise Fail("invalid_request", "close_time_mismatch")
        if "." in c["open_time"][:20]:
            raise Fail("invalid_request", f"bar_alignment bar={bar} open_time={c['open_time']}")
        if int(open_dt.timestamp()) % duration != 0:
            raise Fail("invalid_request", f"bar_alignment bar={bar} open_time={c['open_time']}")

    # V2 数组顺序：candles 按 open_time 升序（同值由唯一键去重规则处理）
    previous_open = None
    for c in doc["candles"]:
        open_dt = parse_time(c["open_time"], "open_time")
        if previous_open is not None and open_dt < previous_open:
            raise Fail("invalid_request", "candles_unsorted")
        previous_open = open_dt

    # V4 状态与 revision 不回退
    last_closed = {}
    for c in doc["candles"]:
        key = (exchange, inst_id, bar, c["open_time"])
        if c["state"] == "provisional" and key in last_closed:
            raise Fail("invalid_request", "state_regression")
        if c["state"] == "closed":
            previous = last_closed.get(key)
            if previous is not None and c["revision"] <= previous:
                raise Fail("invalid_request", "state_regression")
            last_closed[key] = c["revision"] if previous is None else max(previous, c["revision"])

    # V7 覆盖与 gaps
    coverage = doc["coverage"]
    if coverage["covered_ratio"] < 1:
        gaps = coverage["gaps"]
        if not gaps:
            raise Fail("invalid_request", "coverage_gaps_mismatch")
        previous = None
        for gap in gaps:
            start = parse_time(gap["from"], "gaps.from")
            end = parse_time(gap["to"], "gaps.to")
            if end <= start:
                raise Fail("invalid_request", "coverage_gaps_mismatch")
            if previous is not None and start < previous:
                raise Fail("invalid_request", "coverage_gaps_mismatch")
            previous = start


def dedupe(doc):
    query = doc["query"]
    bar = query["bar"]
    best = {}
    total = 0
    for c in doc["candles"]:
        total += 1
        key = (query["exchange"], query["instId"], bar, c["open_time"])
        if key not in best or c["revision"] > best[key]["revision"]:
            best[key] = c
    return list(best.values()), total - len(best)


def load_schema():
    return json.loads(SCHEMA_PATH.read_text())


def validate_document(doc, schema, expected_version):
    if not isinstance(doc, dict):
        raise Fail("invalid_request", "schema field=$")
    if doc.get("contract_version") != expected_version:
        raise Fail("contract_version_unsupported", f"contract_version value={doc.get('contract_version')}")
    validate(doc, schema, "$", schema)
    check_semantics(doc)


def check_one(path, schema, expected_version, expected):
    try:
        rel = str(path.relative_to(PKG))
    except ValueError:
        rel = str(path)
    try:
        doc = json.loads(path.read_text())
    except json.JSONDecodeError:
        return rel, "FAIL", "invalid_request", "invalid_json"
    try:
        validate_document(doc, schema, expected_version)
    except Fail as failure:
        return rel, "FAIL", failure.code, failure.detail
    return rel, "OK", "", ""


def run_all():
    schema = load_schema()
    expected_version = schema["properties"]["contract_version"]["const"]
    expected = json.loads(EXPECTED_PATH.read_text())
    valid = expected.get("valid", {})
    invalid = expected.get("invalid", {})

    failures = 0
    valid_pass = 0
    invalid_pass = 0

    for path in sorted((SAMPLES / "valid").glob("*.json")):
        rel = str(path.relative_to(PKG))
        try:
            doc = json.loads(path.read_text())
            validate_document(doc, schema, expected_version)
        except Fail as failure:
            print(f"FAIL {rel} {failure.code} {failure.detail}")
            failures += 1
            continue
        spec = valid.get(rel, {})
        if "unique_candles" in spec:
            candles, dropped = dedupe(doc)
            if len(candles) != spec["unique_candles"] or dropped != spec.get("dropped", dropped):
                print(f"FAIL {rel} invalid_request dedupe candles={len(candles)} dropped={dropped}")
                failures += 1
                continue
            top = max(c["revision"] for c in candles)
            if "max_revision" in spec and top != spec["max_revision"]:
                print(f"FAIL {rel} invalid_request dedupe max_revision={top}")
                failures += 1
                continue
            print(f"ok {rel} checks=structural+semantic dedupe_unique={len(candles)} max_revision={top} dropped={dropped}")
        else:
            print(f"ok {rel} checks=structural+semantic")
        valid_pass += 1

    for path in sorted((SAMPLES / "invalid").glob("*.json")):
        rel = str(path.relative_to(PKG))
        spec = invalid.get(rel)
        if spec is None:
            print(f"FAIL {rel} invalid_request missing_expected_entry")
            failures += 1
            continue
        got_rel, status, code, detail = check_one(path, schema, expected_version, spec)
        if status != "FAIL":
            print(f"FAIL {rel} expected_failure but passed")
            failures += 1
            continue
        if code != spec["code"] or detail != spec["detail"]:
            print(f"FAIL {rel} unexpected {code} {detail} (want {spec['code']} {spec['detail']})")
            failures += 1
            continue
        print(f"ok {rel} failed_as_expected code={code} detail={detail}")
        invalid_pass += 1

    print(f"RESULT: {'PASS' if failures == 0 else 'FAIL'} valid={valid_pass} invalid={invalid_pass} failures={failures}")
    return 1 if failures else 0


def extract_schema_from_doc():
    text = CONTRACT_MD.read_text()
    blocks = [b for b in re.findall(r"```json\n(.*?)\n```", text, re.S) if "$schema" in b]
    if len(blocks) != 1:
        raise SystemExit(f"契约文档里的 JSON Schema 块数量异常：{len(blocks)}")
    return json.loads(blocks[0])


def check_sync():
    documented = extract_schema_from_doc()
    on_disk = load_schema()
    if documented != on_disk:
        print("FAIL contracts/kline/v0.1/schema.json drift from contract doc")
        return 1
    print("ok contracts/kline/v0.1/schema.json matches contract appendix A")
    return 0


def dump_schema():
    schema = extract_schema_from_doc()
    SCHEMA_PATH.write_text(json.dumps(schema, indent=2, ensure_ascii=False) + "\n")
    print(f"wrote {SCHEMA_PATH.relative_to(ROOT)}")
    return 0


def main():
    parser = argparse.ArgumentParser(description="行情契约 v0.1 离线校验")
    parser.add_argument("--sample", help="只校验一个样本")
    parser.add_argument("--check-sync", action="store_true", help="比对 schema.json 与契约文档")
    parser.add_argument("--dump-schema", action="store_true", help="从契约文档重生成 schema.json")
    args = parser.parse_args()

    if args.dump_schema:
        return dump_schema()
    if args.check_sync:
        return check_sync()

    if args.sample:
        schema = load_schema()
        expected_version = schema["properties"]["contract_version"]["const"]
        path = Path(args.sample)
        if not path.is_absolute():
            path = (ROOT / path).resolve()
        rel, status, code, detail = check_one(path, schema, expected_version, None)
        print(f"{status} {rel} {code} {detail}".strip())
        return 0 if status == "OK" else 1

    return run_all()


if __name__ == "__main__":
    sys.exit(main())
