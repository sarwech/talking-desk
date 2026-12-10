"""fal queue client for the face atlas: upload, run, ledger and a hard budget cap.

FAL_KEY comes from the environment and is never logged or written to disk.
"""
from __future__ import annotations

import json
import os
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

ENDPOINT = "fal-ai/live-portrait/image"
# USD per compute second (api.fal.ai/v1/models/pricing, checked 2026-11-08).
PRICE_PER_SECOND = 0.00125
# Budget held back for each call that is running and not yet in the ledger (slowest call seen: 5.3 s).
RESERVE_USD = 0.01
CONCURRENCY = 6


class BudgetExceeded(RuntimeError):
    pass


class Refused(RuntimeError):
    """fal turned the key away (no balance, a locked account, a bad key): every other call would be too."""


def _request(url: str, *, method="GET", body: bytes | None = None, headers=None, timeout=60, tries=5) -> bytes:
    last: Exception | None = None
    for attempt in range(tries):
        try:
            req = urllib.request.Request(url, data=body, method=method, headers=headers or {})
            with urllib.request.urlopen(req, timeout=timeout) as res:
                return res.read()
        except urllib.error.HTTPError as err:
            if err.code in (401, 403):
                detail = err.read()[:300].decode("utf8", "replace")
                try:
                    detail = json.loads(detail).get("detail", detail)
                except ValueError:
                    pass
                raise Refused(str(detail)) from None
            # Other 4xx are our mistake (bad params): retrying would only cost money.
            if err.code < 500 and err.code not in (408, 429):
                raise RuntimeError(f"{method} {url.split('?')[0]} -> HTTP {err.code}: {err.read()[:300]!r}") from None
            last = err
        except (urllib.error.URLError, TimeoutError, ConnectionError) as err:
            last = err
        time.sleep(1.5 * (attempt + 1))
    raise RuntimeError(f"{method} {url.split('?')[0]} failed after {tries} tries: {last!r}")


def _settings(params: dict) -> dict:
    return {k: v for k, v in params.items() if k != "image_url"}


class Fal:
    def __init__(self, cache: Path, budget_usd: float):
        key = os.environ.get("FAL_KEY")
        if not key:
            raise SystemExit("FAL_KEY is not set (get one at fal.ai/dashboard/keys).")
        self._auth = {"Authorization": f"Key {key}"}
        self.cache = cache
        self.budget = budget_usd
        self.ledger_path = cache / "ledger.jsonl"
        self.pending_path = cache / "pending.json"
        self._lock = threading.Lock()
        self._running = 0
        self._pending: dict[str, dict] = json.loads(self.pending_path.read_text()) if self.pending_path.exists() else {}
        # What each frame on disk was rendered with, so a changed plan re-renders exactly the frames it changed.
        self.rendered_path = cache / "rendered.json"
        self._rendered: dict[str, dict] = json.loads(self.rendered_path.read_text()) if self.rendered_path.exists() else {}

    # --- ledger -----------------------------------------------------------
    def ledger(self) -> list[dict]:
        if not self.ledger_path.exists():
            return []
        return [json.loads(line) for line in self.ledger_path.read_text().splitlines() if line.strip()]

    def spent(self) -> dict:
        rows = self.ledger()
        seconds = sum(r.get("inference_s") or 0 for r in rows)
        return {"calls": len(rows), "inference_s": round(seconds, 2), "usd": round(seconds * PRICE_PER_SECOND, 4)}

    def _reserve(self) -> None:
        with self._lock:
            committed = self.spent()["usd"] + self._running * RESERVE_USD
            if committed + RESERVE_USD > self.budget:
                raise BudgetExceeded(f"budget ${self.budget:.2f} reached (spent ${self.spent()['usd']:.4f})")
            self._running += 1

    def _finish(self, name: str, row: dict | None, forget: bool) -> None:
        with self._lock:
            self._running -= 1
            if forget:
                self._pending.pop(name, None)
                self.pending_path.write_text(json.dumps(self._pending))
            if row:
                with self.ledger_path.open("a") as f:
                    f.write(json.dumps(row) + "\n")

    # --- storage ----------------------------------------------------------
    def upload(self, path: Path, content_type: str) -> str:
        """Put a file on fal's CDN and return its URL."""
        started = _request(
            "https://rest.alpha.fal.ai/storage/upload/initiate?storage_type=fal-cdn-v3",
            method="POST",
            body=json.dumps({"file_name": path.name, "content_type": content_type}).encode(),
            headers={**self._auth, "Content-Type": "application/json"},
        )
        info = json.loads(started)
        _request(info["upload_url"], method="PUT", body=path.read_bytes(), headers={"Content-Type": content_type}, timeout=120)
        return info["file_url"]

    # --- one call ---------------------------------------------------------
    def run(self, name: str, params: dict, out: Path) -> dict:
        """Run one job and save its image to `out`.

        A submitted job is remembered in pending.json until its image is on disk, so a run
        that was interrupted (or lost its connection) collects the result instead of paying twice.
        """
        self._reserve()
        row = None
        forget = False
        try:
            t0 = time.time()
            job = self._pending.get(name)
            if not job or job.get("params") != params:
                sub = json.loads(_request(
                    f"https://queue.fal.run/{ENDPOINT}", method="POST", body=json.dumps(params).encode(),
                    headers={**self._auth, "Content-Type": "application/json"}, tries=1,
                ))
                job = {"params": params, "request_id": sub["request_id"], "status_url": sub["status_url"], "response_url": sub["response_url"]}
                with self._lock:
                    self._pending[name] = job
                    self.pending_path.write_text(json.dumps(self._pending))
            while True:
                status = json.loads(_request(job["status_url"], headers=self._auth))
                if status.get("status") == "COMPLETED":
                    break
                if time.time() - t0 > 600:
                    raise RuntimeError(f"{name}: still {status.get('status')} after 10 min")
                time.sleep(0.8)
            inference = (status.get("metrics") or {}).get("inference_time")
            if not job.get("billed"):
                row = {
                    "name": name, "request_id": job["request_id"], "inference_s": inference,
                    "usd": round((inference or 0) * PRICE_PER_SECOND, 5), "wall_s": round(time.time() - t0, 1),
                    "params": _settings(params),
                }
                job["billed"] = True
            try:
                result = json.loads(_request(job["response_url"], headers=self._auth))
            except RuntimeError as err:
                forget = "HTTP 4" in str(err)  # the job itself failed (bad input); a retry must resubmit
                raise
            if "image" not in result:
                forget = True
                raise RuntimeError(f"{name}: no image in result: {json.dumps(result)[:300]}")
            data = _request(result["image"]["url"], timeout=120)
            tmp = out.with_suffix(".part")
            tmp.write_bytes(data)
            tmp.replace(out)
            with self._lock:
                self._rendered[name] = _settings(params)
                self.rendered_path.write_text(json.dumps(self._rendered))
            forget = True
            return row or {"name": name, "inference_s": inference or 0, "usd": 0.0, "wall_s": round(time.time() - t0, 1)}
        finally:
            self._finish(name, row, forget)

    # --- many calls -------------------------------------------------------
    def run_all(self, jobs: dict[str, dict], out_dir: Path, log=print) -> None:
        """Run every job whose image isn't on disk yet, CONCURRENCY at a time. Stops at the budget."""
        out_dir.mkdir(parents=True, exist_ok=True)
        todo = {n: p for n, p in jobs.items() if not (out_dir / f"{n}.png").exists() or self._rendered.get(n) != _settings(p)}
        log(f"fal: {len(jobs) - len(todo)} of {len(jobs)} frames on disk, {len(todo)} to render; spent so far {self.spent()}")
        if not todo:
            return
        failed: list[str] = []
        with ThreadPoolExecutor(max_workers=CONCURRENCY) as pool:
            futures = {pool.submit(self.run, n, p, out_dir / f"{n}.png"): n for n, p in todo.items()}
            for i, fut in enumerate(as_completed(futures), 1):
                name = futures[fut]
                try:
                    row = fut.result()
                    log(f"  [{i}/{len(todo)}] {name}  {row['inference_s']:.2f}s  ${row['usd']:.4f}  (wall {row['wall_s']}s)")
                except BudgetExceeded as err:
                    for other in futures:
                        other.cancel()
                    raise SystemExit(f"Stopped: {err}. Frames so far are kept; raise --budget to continue.")
                except Refused as err:
                    for other in futures:
                        other.cancel()
                    raise SystemExit(f"fal said no: {err}\nFrames so far are kept; run again once that's sorted.")
                except Exception as err:  # keep going: the run is resumable
                    failed.append(name)
                    log(f"  [{i}/{len(todo)}] {name}  FAILED: {str(err)[:200]}")
        log(f"fal: done; ledger total {self.spent()}")
        if failed:
            raise SystemExit(f"{len(failed)} frames failed ({', '.join(failed[:6])}…). Run again to retry just those.")
