"""AWS Lambda handler for gofun-oekaki (5-minute drawing game).

Uses only Python standard library and boto3 (preinstalled in Lambda runtime).
"""

from __future__ import annotations

import base64
import hmac
import json
import os
import random
import re
import time
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any

_S3_KEY_PATTERN = re.compile(r"^art/[a-f0-9-]{8,64}\.webp$")


@dataclass(frozen=True)
class Config:
    table_name: str
    bucket_name: str
    passcode: str
    max_art_count: int = 1000
    max_image_bytes: int = 1_048_576  # 1 MiB
    lock_timeout_seconds: int = 900  # 15 min
    draw_duration_seconds: int = 300  # 5 min
    put_url_expires_seconds: int = 600  # 10 min
    get_url_expires_seconds: int = 1800  # 30 min
    gallery_default_limit: int = 50
    gallery_max_limit: int = 100
    allowed_origin: str = "*"

    @classmethod
    def from_env(cls) -> "Config":
        return cls(
            table_name=os.environ.get("TABLE_NAME", ""),
            bucket_name=os.environ.get("BUCKET_NAME", ""),
            passcode=os.environ.get("APP_PASSCODE", ""),
            max_art_count=int(os.environ.get("MAX_ART_COUNT", "1000")),
            max_image_bytes=int(os.environ.get("MAX_IMAGE_BYTES", "1048576")),
            lock_timeout_seconds=int(os.environ.get("LOCK_TIMEOUT_SECONDS", "900")),
            draw_duration_seconds=int(os.environ.get("DRAW_DURATION_SECONDS", "300")),
            put_url_expires_seconds=int(os.environ.get("PUT_URL_EXPIRES_SECONDS", "600")),
            get_url_expires_seconds=int(os.environ.get("GET_URL_EXPIRES_SECONDS", "1800")),
            gallery_default_limit=int(os.environ.get("GALLERY_DEFAULT_LIMIT", "50")),
            allowed_origin=os.environ.get("ALLOWED_ORIGIN", "*"),
        )


def _response(status_code: int, body: dict[str, Any], allowed_origin: str) -> dict[str, Any]:
    return {
        "statusCode": status_code,
        "headers": {
            "Content-Type": "application/json; charset=utf-8",
            "Access-Control-Allow-Origin": allowed_origin,
            "Access-Control-Allow-Headers": "Content-Type,X-Passcode",
            "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
            "Cache-Control": "no-store",
        },
        "body": json.dumps(body, ensure_ascii=False),
    }


def _get_header(headers: dict[str, Any] | None, name: str) -> str:
    if not headers:
        return ""
    target = name.lower()
    for key, value in headers.items():
        if key.lower() == target and isinstance(value, str):
            return value
    return ""


def _parse_json_body(event: dict[str, Any]) -> dict[str, Any]:
    raw = event.get("body")
    if not raw:
        return {}
    if event.get("isBase64Encoded"):
        raw = base64.b64decode(raw).decode("utf-8")
    if isinstance(raw, str):
        parsed = json.loads(raw)
        if not isinstance(parsed, dict):
            raise ValueError("Request body must be a JSON object.")
        return parsed
    if isinstance(raw, dict):
        return raw
    raise ValueError("Invalid request body.")


def _iso_now(ts: float) -> str:
    return datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


def _is_conditional_check_failed(exc: Exception) -> bool:
    resp = getattr(exc, "response", None)
    if isinstance(resp, dict):
        code = resp.get("Error", {}).get("Code")
        return code in {"ConditionalCheckFailedException", "TransactionCanceledException"}
    return exc.__class__.__name__ in {"ConditionalCheckFailedException", "TransactionCanceledException"}


def _is_not_found(exc: Exception) -> bool:
    resp = getattr(exc, "response", None)
    if isinstance(resp, dict):
        code = str(resp.get("Error", {}).get("Code", ""))
        status = resp.get("ResponseMetadata", {}).get("HTTPStatusCode")
        return code in {"404", "NoSuchKey", "NotFound"} or status == 404
    return False


def _sanitize_text(value: Any, max_len: int) -> str:
    if value is None:
        return ""
    text = str(value).strip()
    return text[:max_len]


def _count_arts(ddb_client: Any, table_name: str) -> int:
    total = 0
    kwargs: dict[str, Any] = {
        "TableName": table_name,
        "KeyConditionExpression": "PK = :pk",
        "ExpressionAttributeValues": {":pk": {"S": "ART"}},
        "Select": "COUNT",
    }
    while True:
        res = ddb_client.query(**kwargs)
        total += int(res.get("Count", 0))
        last_key = res.get("LastEvaluatedKey")
        if not last_key:
            break
        kwargs["ExclusiveStartKey"] = last_key
    return total


def _handle_create_prompt(
    event: dict[str, Any],
    ddb_client: Any,
    cfg: Config,
    now_ts: float,
) -> dict[str, Any]:
    try:
        data = _parse_json_body(event)
    except (json.JSONDecodeError, ValueError) as exc:
        return _response(400, {"error": str(exc)}, cfg.allowed_origin)

    text = _sanitize_text(data.get("text"), 100)
    if not text:
        return _response(400, {"error": "お題を入力してください。"}, cfg.allowed_origin)
    author_name = _sanitize_text(data.get("author_name"), 40)

    prompt_id = str(uuid.uuid4())
    created_at = _iso_now(now_ts)
    sk = f"{created_at}#{prompt_id}"

    item: dict[str, Any] = {
        "PK": {"S": "PROMPT"},
        "SK": {"S": sk},
        "prompt_id": {"S": prompt_id},
        "text": {"S": text},
        "status": {"S": "open"},
        "created_at": {"S": created_at},
    }
    if author_name:
        item["author_name"] = {"S": author_name}

    ddb_client.put_item(TableName=cfg.table_name, Item=item)
    return _response(
        201,
        {
            "prompt_id": prompt_id,
            "sk": sk,
            "text": text,
            "author_name": author_name,
            "status": "open",
            "created_at": created_at,
        },
        cfg.allowed_origin,
    )


def _list_available_prompts(ddb_client: Any, cfg: Config, stale_before: int) -> list[dict[str, Any]]:
    candidates: list[dict[str, Any]] = []
    kwargs: dict[str, Any] = {
        "TableName": cfg.table_name,
        "KeyConditionExpression": "PK = :pk",
        "ExpressionAttributeValues": {":pk": {"S": "PROMPT"}},
    }
    while True:
        res = ddb_client.query(**kwargs)
        for item in res.get("Items", []):
            status = item.get("status", {}).get("S", "")
            locked_at = int(item.get("locked_at", {}).get("N", "0"))
            if status == "open" or (status == "drawing" and locked_at < stale_before):
                candidates.append(item)
        last_key = res.get("LastEvaluatedKey")
        if not last_key:
            break
        kwargs["ExclusiveStartKey"] = last_key
    return candidates


def _handle_draw_start(
    event: dict[str, Any],
    ddb_client: Any,
    s3_client: Any,
    cfg: Config,
    now_ts: float,
    rng: random.Random,
) -> dict[str, Any]:
    try:
        data = _parse_json_body(event)
    except (json.JSONDecodeError, ValueError) as exc:
        return _response(400, {"error": str(exc)}, cfg.allowed_origin)

    # Free-tier storage guardrail: cap total saved artworks
    if _count_arts(ddb_client, cfg.table_name) >= cfg.max_art_count:
        return _response(
            429,
            {"error": f"作品の保存上限（{cfg.max_art_count}件）に達しました。管理者に確認してください。"},
            cfg.allowed_origin,
        )

    artist_name = _sanitize_text(data.get("artist_name"), 40)
    now_sec = int(now_ts)
    stale_before = now_sec - cfg.lock_timeout_seconds

    candidates = _list_available_prompts(ddb_client, cfg, stale_before)
    if not candidates:
        return _response(404, {"error": "現在描けるお題がありません。先にお題を投入してください。"}, cfg.allowed_origin)

    rng.shuffle(candidates)

    for chosen in candidates[:5]:
        sk = chosen["SK"]["S"]
        try:
            update_expr = "SET #s = :drawing, locked_at = :now"
            expr_values: dict[str, Any] = {
                ":drawing": {"S": "drawing"},
                ":open": {"S": "open"},
                ":now": {"N": str(now_sec)},
                ":stale_before": {"N": str(stale_before)},
            }
            if artist_name:
                update_expr += ", drawn_by = :drawn_by"
                expr_values[":drawn_by"] = {"S": artist_name}

            ddb_client.update_item(
                TableName=cfg.table_name,
                Key={"PK": {"S": "PROMPT"}, "SK": {"S": sk}},
                UpdateExpression=update_expr,
                ConditionExpression="#s = :open OR (#s = :drawing AND (attribute_not_exists(locked_at) OR locked_at < :stale_before))",
                ExpressionAttributeNames={"#s": "status"},
                ExpressionAttributeValues=expr_values,
            )
        except Exception as exc:
            if _is_conditional_check_failed(exc):
                continue
            raise

        art_id = str(uuid.uuid4())
        s3_key = f"art/{art_id}.webp"
        expires_at_ms = int((now_ts + cfg.draw_duration_seconds) * 1000)

        upload_url = s3_client.generate_presigned_url(
            ClientMethod="put_object",
            Params={
                "Bucket": cfg.bucket_name,
                "Key": s3_key,
                "ContentType": "image/webp",
            },
            ExpiresIn=cfg.put_url_expires_seconds,
        )

        return _response(
            200,
            {
                "prompt_id": chosen.get("prompt_id", {}).get("S", ""),
                "prompt_sk": sk,
                "prompt_text": chosen.get("text", {}).get("S", ""),
                "prompt_author": chosen.get("author_name", {}).get("S", ""),
                "art_id": art_id,
                "s3_key": s3_key,
                "upload_url": upload_url,
                "content_type": "image/webp",
                "max_image_bytes": cfg.max_image_bytes,
                "server_now_ms": int(now_ts * 1000),
                "expires_at_ms": expires_at_ms,
                "draw_duration_seconds": cfg.draw_duration_seconds,
            },
            cfg.allowed_origin,
        )

    return _response(409, {"error": "他の方とお題が競合しました。もう一度お試しください。"}, cfg.allowed_origin)


def _handle_draw_submit(
    event: dict[str, Any],
    ddb_client: Any,
    s3_client: Any,
    cfg: Config,
    now_ts: float,
) -> dict[str, Any]:
    try:
        data = _parse_json_body(event)
    except (json.JSONDecodeError, ValueError) as exc:
        return _response(400, {"error": str(exc)}, cfg.allowed_origin)

    prompt_sk = _sanitize_text(data.get("prompt_sk"), 128)
    prompt_id = _sanitize_text(data.get("prompt_id"), 64)
    prompt_text = _sanitize_text(data.get("prompt_text"), 100)
    s3_key = _sanitize_text(data.get("s3_key"), 128)
    artist_name = _sanitize_text(data.get("artist_name"), 40)
    timed_out = bool(data.get("timed_out", False))

    if not prompt_sk or not prompt_text or not _S3_KEY_PATTERN.match(s3_key):
        return _response(400, {"error": "提出データが不正です。"}, cfg.allowed_origin)

    # Confirm upload exists and enforce per-image size limit
    try:
        head = s3_client.head_object(Bucket=cfg.bucket_name, Key=s3_key)
    except Exception as exc:
        if _is_not_found(exc):
            return _response(400, {"error": "画像アップロードが確認できませんでした。"}, cfg.allowed_origin)
        raise

    content_length = int(head.get("ContentLength", 0))
    if content_length <= 0 or content_length > cfg.max_image_bytes:
        return _response(
            413,
            {"error": f"画像サイズ上限（{cfg.max_image_bytes} bytes）を超えています。"},
            cfg.allowed_origin,
        )

    art_id = s3_key.removeprefix("art/").removesuffix(".webp")
    created_at = _iso_now(now_ts)
    art_sk = f"{created_at}#{art_id}"

    art_item: dict[str, Any] = {
        "PK": {"S": "ART"},
        "SK": {"S": art_sk},
        "art_id": {"S": art_id},
        "prompt_id": {"S": prompt_id},
        "prompt_text": {"S": prompt_text},
        "s3_key": {"S": s3_key},
        "created_at": {"S": created_at},
        "timed_out": {"BOOL": timed_out},
        "reactions": {"M": {}},
        "size_bytes": {"N": str(content_length)},
    }
    if artist_name:
        art_item["artist_name"] = {"S": artist_name}

    try:
        ddb_client.transact_write_items(
            TransactItems=[
                {
                    "Put": {
                        "TableName": cfg.table_name,
                        "Item": art_item,
                        "ConditionExpression": "attribute_not_exists(PK)",
                    }
                },
                {
                    "Update": {
                        "TableName": cfg.table_name,
                        "Key": {"PK": {"S": "PROMPT"}, "SK": {"S": prompt_sk}},
                        "UpdateExpression": "SET #s = :done, completed_at = :completed_at",
                        "ConditionExpression": "attribute_exists(PK) AND #s = :drawing",
                        "ExpressionAttributeNames": {"#s": "status"},
                        "ExpressionAttributeValues": {
                            ":done": {"S": "done"},
                            ":drawing": {"S": "drawing"},
                            ":completed_at": {"S": created_at},
                        },
                    }
                },
            ]
        )
    except Exception as exc:
        if _is_conditional_check_failed(exc):
            return _response(409, {"error": "このお題はすでに提出済みか期限切れです。"}, cfg.allowed_origin)
        raise

    return _response(
        201,
        {
            "art_id": art_id,
            "art_sk": art_sk,
            "prompt_id": prompt_id,
            "prompt_text": prompt_text,
            "artist_name": artist_name,
            "created_at": created_at,
            "timed_out": timed_out,
        },
        cfg.allowed_origin,
    )


def _handle_get_gallery(
    event: dict[str, Any],
    ddb_client: Any,
    s3_client: Any,
    cfg: Config,
) -> dict[str, Any]:
    params = event.get("queryStringParameters") or {}
    try:
        limit = int(params.get("limit", cfg.gallery_default_limit))
    except (TypeError, ValueError):
        limit = cfg.gallery_default_limit
    limit = max(1, min(limit, cfg.gallery_max_limit))

    kwargs: dict[str, Any] = {
        "TableName": cfg.table_name,
        "KeyConditionExpression": "PK = :pk",
        "ExpressionAttributeValues": {":pk": {"S": "ART"}},
        "ScanIndexForward": False,
        "Limit": limit,
    }

    next_token = params.get("next_token")
    if next_token:
        try:
            start_key = json.loads(base64.urlsafe_b64decode(next_token.encode("ascii")).decode("utf-8"))
            kwargs["ExclusiveStartKey"] = start_key
        except Exception:
            return _response(400, {"error": "ページトークンが不正です。"}, cfg.allowed_origin)

    res = ddb_client.query(**kwargs)
    items = []
    for raw in res.get("Items", []):
        s3_key = raw.get("s3_key", {}).get("S", "")
        image_url = s3_client.generate_presigned_url(
            ClientMethod="get_object",
            Params={"Bucket": cfg.bucket_name, "Key": s3_key},
            ExpiresIn=cfg.get_url_expires_seconds,
        )
        reactions_raw = raw.get("reactions", {}).get("M", {})
        reactions = {k: int(v.get("N", "0")) for k, v in reactions_raw.items()}
        items.append(
            {
                "art_id": raw.get("art_id", {}).get("S", ""),
                "art_sk": raw.get("SK", {}).get("S", ""),
                "prompt_id": raw.get("prompt_id", {}).get("S", ""),
                "prompt_text": raw.get("prompt_text", {}).get("S", ""),
                "artist_name": raw.get("artist_name", {}).get("S", ""),
                "created_at": raw.get("created_at", {}).get("S", ""),
                "timed_out": bool(raw.get("timed_out", {}).get("BOOL", False)),
                "reactions": reactions,
                "image_url": image_url,
            }
        )

    out_token = None
    last_key = res.get("LastEvaluatedKey")
    if last_key:
        out_token = base64.urlsafe_b64encode(json.dumps(last_key).encode("utf-8")).decode("ascii")

    return _response(
        200,
        {
            "items": items,
            "next_token": out_token,
        },
        cfg.allowed_origin,
    )


def dispatch(
    event: dict[str, Any],
    ddb_client: Any,
    s3_client: Any,
    cfg: Config,
    now_ts: float | None = None,
    rng: random.Random | None = None,
) -> dict[str, Any]:
    """Testable entrypoint with injected AWS clients, config, clock, and RNG."""
    http = event.get("requestContext", {}).get("http", {})
    method = str(http.get("method") or event.get("httpMethod") or "").upper()
    path = str(http.get("path") or event.get("rawPath") or event.get("path") or "")

    if method == "OPTIONS":
        return _response(204, {}, cfg.allowed_origin)

    # Constant-time shared passcode check via X-Passcode header
    provided_passcode = _get_header(event.get("headers"), "X-Passcode")
    if not cfg.passcode or not hmac.compare_digest(provided_passcode, cfg.passcode):
        return _response(401, {"error": "合言葉が正しくありません。"}, cfg.allowed_origin)

    current_ts = time.time() if now_ts is None else now_ts
    current_rng = random.Random() if rng is None else rng

    if method == "POST" and path == "/prompts":
        return _handle_create_prompt(event, ddb_client, cfg, current_ts)
    if method == "POST" and path == "/draw/start":
        return _handle_draw_start(event, ddb_client, s3_client, cfg, current_ts, current_rng)
    if method == "POST" and path == "/draw/submit":
        return _handle_draw_submit(event, ddb_client, s3_client, cfg, current_ts)
    if method == "GET" and path == "/gallery":
        return _handle_get_gallery(event, ddb_client, s3_client, cfg)

    return _response(404, {"error": "Not Found"}, cfg.allowed_origin)


# Lazy-initialized AWS clients for Lambda warm reuse
_DDB_CLIENT: Any = None
_S3_CLIENT: Any = None
_CONFIG: Config | None = None


def lambda_handler(event: dict[str, Any], _context: Any) -> dict[str, Any]:
    global _DDB_CLIENT, _S3_CLIENT, _CONFIG
    if _DDB_CLIENT is None or _S3_CLIENT is None or _CONFIG is None:
        import boto3
        from botocore.config import Config as BotoConfig

        _CONFIG = Config.from_env()
        region = os.environ.get("AWS_REGION") or os.environ.get("AWS_DEFAULT_REGION")
        _DDB_CLIENT = boto3.client("dynamodb", region_name=region)
        _S3_CLIENT = boto3.client(
            "s3",
            region_name=region,
            endpoint_url=f"https://s3.{region}.amazonaws.com" if region else None,
            config=BotoConfig(
                signature_version="s3v4",
                s3={"addressing_style": "virtual"},
            ),
        )

    return dispatch(event, _DDB_CLIENT, _S3_CLIENT, _CONFIG)
