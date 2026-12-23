import json
import random
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import handler  # noqa: E402


class FakeClientError(Exception):
    def __init__(self, code: str, status: int = 400):
        super().__init__(code)
        self.response = {
            "Error": {"Code": code},
            "ResponseMetadata": {"HTTPStatusCode": status},
        }


class FakeDDB:
    def __init__(self):
        self.items: dict[tuple[str, str], dict] = {}
        self.fail_next_update = False

    def put_item(self, TableName, Item):
        key = (Item["PK"]["S"], Item["SK"]["S"])
        self.items[key] = dict(Item)

    def query(self, TableName, KeyConditionExpression, ExpressionAttributeValues, Select=None, ScanIndexForward=True, Limit=None, ExclusiveStartKey=None):
        pk = ExpressionAttributeValues[":pk"]["S"]
        matched = [v for (p, _), v in self.items.items() if p == pk]
        matched.sort(key=lambda x: x["SK"]["S"], reverse=not ScanIndexForward)
        if Limit is not None:
            matched = matched[:Limit]
        if Select == "COUNT":
            return {"Count": len(matched)}
        return {"Items": matched}

    def update_item(self, TableName, Key, UpdateExpression, ConditionExpression, ExpressionAttributeNames, ExpressionAttributeValues):
        if self.fail_next_update:
            self.fail_next_update = False
            raise FakeClientError("ConditionalCheckFailedException")
        k = (Key["PK"]["S"], Key["SK"]["S"])
        item = self.items.get(k)
        if not item:
            raise FakeClientError("ConditionalCheckFailedException")
        status = item["status"]["S"]
        locked_at = int(item.get("locked_at", {}).get("N", "0"))
        stale_before = int(ExpressionAttributeValues[":stale_before"]["N"])
        if not (status == "open" or (status == "drawing" and locked_at < stale_before)):
            raise FakeClientError("ConditionalCheckFailedException")
        item["status"] = ExpressionAttributeValues[":drawing"]
        item["locked_at"] = ExpressionAttributeValues[":now"]
        if ":drawn_by" in ExpressionAttributeValues:
            item["drawn_by"] = ExpressionAttributeValues[":drawn_by"]

    def transact_write_items(self, TransactItems):
        put = TransactItems[0]["Put"]
        upd = TransactItems[1]["Update"]
        art_item = put["Item"]
        art_key = (art_item["PK"]["S"], art_item["SK"]["S"])
        prompt_key = (upd["Key"]["PK"]["S"], upd["Key"]["SK"]["S"])
        prompt_item = self.items.get(prompt_key)
        if art_key in self.items:
            raise FakeClientError("TransactionCanceledException")
        if not prompt_item or prompt_item["status"]["S"] != "drawing":
            raise FakeClientError("TransactionCanceledException")
        self.items[art_key] = dict(art_item)
        prompt_item["status"] = upd["ExpressionAttributeValues"][":done"]
        prompt_item["completed_at"] = upd["ExpressionAttributeValues"][":completed_at"]


class FakeS3:
    def __init__(self):
        self.objects: dict[str, int] = {}

    def generate_presigned_url(self, ClientMethod, Params, ExpiresIn):
        return f"https://example.com/{ClientMethod}/{Params['Key']}?exp={ExpiresIn}"

    def head_object(self, Bucket, Key):
        if Key not in self.objects:
            raise FakeClientError("NoSuchKey", status=404)
        return {"ContentLength": self.objects[Key]}


def _event(method: str, path: str, body=None, passcode="secret", query=None):
    headers = {}
    if passcode is not None:
        headers["x-passcode"] = passcode
    return {
        "requestContext": {"http": {"method": method, "path": path}},
        "headers": headers,
        "body": json.dumps(body) if body is not None else None,
        "queryStringParameters": query,
    }


class TestHandler(unittest.TestCase):
    def setUp(self):
        self.ddb = FakeDDB()
        self.s3 = FakeS3()
        self.cfg = handler.Config(
            table_name="tbl",
            bucket_name="bkt",
            passcode="secret",
            max_art_count=2,
            max_image_bytes=1024,
            lock_timeout_seconds=900,
            draw_duration_seconds=300,
            allowed_origin="https://user.github.io",
        )

    def test_auth_rejects_wrong_passcode(self):
        res = handler.dispatch(_event("GET", "/gallery", passcode="wrong"), self.ddb, self.s3, self.cfg)
        self.assertEqual(res["statusCode"], 401)
        self.assertEqual(res["headers"]["Access-Control-Allow-Origin"], "https://user.github.io")

    def test_options_preflight_allows_without_passcode(self):
        res = handler.dispatch(_event("OPTIONS", "/prompts", passcode=None), self.ddb, self.s3, self.cfg)
        self.assertEqual(res["statusCode"], 204)

    def test_full_game_flow(self):
        # 1. Create prompt
        res1 = handler.dispatch(
            _event("POST", "/prompts", {"text": "空飛ぶたこ焼き", "author_name": "太郎"}),
            self.ddb, self.s3, self.cfg, now_ts=1000.0,
        )
        self.assertEqual(res1["statusCode"], 201)

        # 2. Start draw
        res2 = handler.dispatch(
            _event("POST", "/draw/start", {"artist_name": "花子"}),
            self.ddb, self.s3, self.cfg, now_ts=1010.0, rng=random.Random(0),
        )
        self.assertEqual(res2["statusCode"], 200)
        start = json.loads(res2["body"])
        self.assertEqual(start["prompt_text"], "空飛ぶたこ焼き")
        self.assertEqual(start["expires_at_ms"], (1010 + 300) * 1000)
        self.assertIn("put_object", start["upload_url"])

        # 3. Submit without upload -> 400
        res_missing = handler.dispatch(
            _event("POST", "/draw/submit", {
                "prompt_sk": start["prompt_sk"],
                "prompt_id": start["prompt_id"],
                "prompt_text": start["prompt_text"],
                "s3_key": start["s3_key"],
                "artist_name": "花子",
            }),
            self.ddb, self.s3, self.cfg, now_ts=1050.0,
        )
        self.assertEqual(res_missing["statusCode"], 400)

        # 4. Upload fake image & submit
        self.s3.objects[start["s3_key"]] = 512
        res3 = handler.dispatch(
            _event("POST", "/draw/submit", {
                "prompt_sk": start["prompt_sk"],
                "prompt_id": start["prompt_id"],
                "prompt_text": start["prompt_text"],
                "s3_key": start["s3_key"],
                "artist_name": "花子",
                "timed_out": True,
            }),
            self.ddb, self.s3, self.cfg, now_ts=1310.0,
        )
        self.assertEqual(res3["statusCode"], 201)

        # 5. Gallery returns submitted art with presigned GET url
        res4 = handler.dispatch(_event("GET", "/gallery"), self.ddb, self.s3, self.cfg)
        self.assertEqual(res4["statusCode"], 200)
        gallery = json.loads(res4["body"])
        self.assertEqual(len(gallery["items"]), 1)
        self.assertEqual(gallery["items"][0]["prompt_text"], "空飛ぶたこ焼き")
        self.assertTrue(gallery["items"][0]["timed_out"])
        self.assertIn("get_object", gallery["items"][0]["image_url"])

    def test_stale_lock_recovery(self):
        handler.dispatch(_event("POST", "/prompts", {"text": "猫"}), self.ddb, self.s3, self.cfg, now_ts=1000.0)
        first = handler.dispatch(_event("POST", "/draw/start", {}), self.ddb, self.s3, self.cfg, now_ts=1000.0)
        self.assertEqual(first["statusCode"], 200)

        # Immediately trying again -> 404 (locked)
        too_soon = handler.dispatch(_event("POST", "/draw/start", {}), self.ddb, self.s3, self.cfg, now_ts=1500.0)
        self.assertEqual(too_soon["statusCode"], 404)

        # After 901 seconds -> recovered and assignable again
        recovered = handler.dispatch(_event("POST", "/draw/start", {}), self.ddb, self.s3, self.cfg, now_ts=1901.0)
        self.assertEqual(recovered["statusCode"], 200)

    def test_size_and_art_count_limits(self):
        # Image too large -> 413
        handler.dispatch(_event("POST", "/prompts", {"text": "山"}), self.ddb, self.s3, self.cfg, now_ts=1000.0)
        s = json.loads(handler.dispatch(_event("POST", "/draw/start", {}), self.ddb, self.s3, self.cfg, now_ts=1001.0)["body"])
        self.s3.objects[s["s3_key"]] = 2048
        too_big = handler.dispatch(_event("POST", "/draw/submit", {
            "prompt_sk": s["prompt_sk"],
            "prompt_id": s["prompt_id"],
            "prompt_text": s["prompt_text"],
            "s3_key": s["s3_key"],
        }), self.ddb, self.s3, self.cfg, now_ts=1010.0)
        self.assertEqual(too_big["statusCode"], 413)

        # Art count limit reached (max_art_count=2) -> 429
        self.ddb.items[("ART", "a1")] = {"PK": {"S": "ART"}, "SK": {"S": "a1"}}
        self.ddb.items[("ART", "a2")] = {"PK": {"S": "ART"}, "SK": {"S": "a2"}}
        capped = handler.dispatch(_event("POST", "/draw/start", {}), self.ddb, self.s3, self.cfg, now_ts=1020.0)
        self.assertEqual(capped["statusCode"], 429)


if __name__ == "__main__":
    unittest.main()
