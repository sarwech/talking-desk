"""Tiny fal queue client for concept images. FAL_KEY comes from the environment and is never printed.
Usage: gen.py <endpoint> <out-prefix> <json-params>   (appends one line per call to ledger.jsonl)"""
import json, os, sys, time, urllib.request, urllib.error
KEY = os.environ["FAL_KEY"]; H = {"Authorization": "Key " + KEY, "Content-Type": "application/json"}
def call(url, body=None, method="GET", timeout=120):
    req = urllib.request.Request(url, data=json.dumps(body).encode() if body is not None else None, method=method, headers=H)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r: return json.loads(r.read())
    except urllib.error.HTTPError as e:
        raise SystemExit(f"HTTP {e.code} from {url.split('?')[0]}: {e.read()[:600]!r}")
def upload(path):
    """Uploads a local file to fal storage and returns its URL."""
    import mimetypes
    ctype = mimetypes.guess_type(path)[0] or "application/octet-stream"
    init = call("https://rest.alpha.fal.ai/storage/upload/initiate?storage_type=fal-cdn-v3", {"content_type": ctype, "file_name": os.path.basename(path)}, "POST")
    req = urllib.request.Request(init["upload_url"], data=open(path, "rb").read(), method="PUT", headers={"Content-Type": ctype})
    urllib.request.urlopen(req, timeout=300).read()
    return init["file_url"]
def run(endpoint, params, prefix):
    for k, v in list(params.items()):  # local files → uploaded URLs
        if isinstance(v, str) and v.startswith("file:"): params[k] = upload(v[5:])
        if isinstance(v, list): params[k] = [upload(x[5:]) if isinstance(x, str) and x.startswith("file:") else x for x in v]
    t0 = time.time()
    q = call(f"https://queue.fal.run/{endpoint}", params, "POST")
    while True:
        st = call(q["status_url"])
        if st["status"] == "COMPLETED": break
        if st["status"] not in ("IN_QUEUE", "IN_PROGRESS"): raise SystemExit(f"fal status {st['status']}: {json.dumps(st)[:400]}")
        if time.time() - t0 > 420: raise SystemExit("timed out")
        time.sleep(2)
    res = call(q["response_url"])
    outs = []
    for i, im in enumerate(res.get("images") or ([res["image"]] if res.get("image") else [])):
        ext = ".png" if "png" in (im.get("content_type") or im["url"]) else ".jpg"
        out = f"{prefix}-{i}{ext}"
        urllib.request.urlretrieve(im["url"], out); outs.append(out)
    with open("ledger.jsonl", "a") as f: f.write(json.dumps({"endpoint": endpoint, "images": len(outs), "s": round(time.time() - t0, 1), "out": outs}) + "\n")
    print(endpoint, "→", outs, f"{time.time()-t0:.0f}s")
if __name__ == "__main__":
    run(sys.argv[1], json.loads(sys.argv[3]), sys.argv[2])
