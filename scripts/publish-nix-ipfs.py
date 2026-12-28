#!/usr/bin/env python3
"""Publish Nix build outputs of stegno-cf to IPFS and the public ipfs-public Worker.

Usage:
  python3 scripts/publish-nix-ipfs.py /nix/store/<hash>-stegno-wasm-0.1.0 ...

For each Nix store path:
  - compute the NAR hash (`nix hash path --base32`)
  - build a deterministic tar.gz of the store path (zero mtimes, sorted, gzip -n)
  - add the tarball to the local IPFS node as one raw CIDv1 block and pin it
  - copy the bytes into the ipfs-public Worker assets and manifest.json
Then it writes a manifest (also added to IPFS), deploys the ipfs-public Worker,
and verifies each public URL by sha256.

Env: IPFS_API (default http://127.0.0.1:8090), IPFS_PUBLIC_BASE,
IPFS_PUBLIC_ROOT, IPFS_WRITE_TOKEN (else read from the SOPS registry),
CLOUDFLARE_API_TOKEN/CLOUDFLARE_ACCOUNT_ID (else read from the SOPS registry).
"""
import hashlib
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request

IPFS_API = os.environ.get("IPFS_API", "http://127.0.0.1:8090").rstrip("/")
PUBLIC_BASE = os.environ.get("IPFS_PUBLIC_BASE", "https://ipfs-public.jmikedupont2.workers.dev").rstrip("/")
CF_ROOT = pathlib.Path(os.environ.get("IPFS_PUBLIC_ROOT", "/mnt/data3/kant/ipfs-public"))
CF = CF_ROOT / "cf"
REGISTRY = "/mnt/data1/kant/pastebin/.sops/registry.sops.yaml"
AGE_KEY = str(pathlib.Path.home() / ".config/sops/age/keys.txt")
MAX_BLOCK = 16 * 1024 * 1024


def sops_extract(field_path):
    env = dict(os.environ)
    env.setdefault("SOPS_AGE_KEY_FILE", AGE_KEY)
    out = subprocess.check_output(
        ["sops", "-d", "--extract", field_path, REGISTRY], env=env, text=True)
    return out.strip().strip('"')


def ipfs_token():
    t = os.environ.get("IPFS_WRITE_TOKEN", "").strip()
    return t or sops_extract('["IPFS_WRITE_TOKEN"]')


def varint(n):
    out = bytearray()
    while True:
        b = n & 0x7F
        n >>= 7
        if n:
            out.append(b | 0x80)
        else:
            out.append(b)
            return bytes(out)


def b32(raw):
    alphabet = "abcdefghijklmnopqrstuvwxyz234567"
    bits = acc = 0
    out = []
    for byte in raw:
        acc = (acc << 8) | byte
        bits += 8
        while bits >= 5:
            bits -= 5
            out.append(alphabet[(acc >> bits) & 31])
    if bits:
        out.append(alphabet[(acc << (5 - bits)) & 31])
    return "b" + "".join(out)


def raw_cid(data):
    digest = hashlib.sha256(data).digest()
    return b32(b"\x01" + varint(0x55) + b"\x12\x20" + digest)


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def ipfs_put(path, token):
    data = pathlib.Path(path).read_bytes()
    if len(data) > MAX_BLOCK:
        raise SystemExit(f"{path}: {len(data)} B exceeds the {MAX_BLOCK} B raw block limit")
    cid = raw_cid(data)
    for url, method, body in (
        (f"{IPFS_API}/api/ipfs/block/{cid}", "PUT", data),
        (f"{IPFS_API}/api/ipfs/pin/{cid}", "POST", b""),
    ):
        req = urllib.request.Request(url, data=body, method=method)
        req.add_header("x-ipfs-token", token)
        req.add_header("Content-Type", "application/octet-stream")
        with urllib.request.urlopen(req, timeout=120) as resp:
            if resp.status != 200:
                raise SystemExit(f"{method} {url}: HTTP {resp.status}")
    return cid


def worker_put(cid, path, label, mime):
    data = pathlib.Path(path).read_bytes()
    sha = hashlib.sha256(data).hexdigest()
    for dest in (CF_ROOT / "files" / cid, CF / "assets" / "files" / cid):
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(data)
        os.chmod(dest, 0o644)
    man_path = CF / "assets" / "manifest.json"
    man = json.loads(man_path.read_text())
    man[cid] = {"bytes": len(data), "sha256": sha, "type": mime}
    tmp = man_path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(man, separators=(",", ":"), sort_keys=True))
    os.replace(tmp, man_path)
    tsv = CF_ROOT / "public.tsv"
    if not (tsv.exists() and (cid + "\t") in tsv.read_text()):
        now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        with open(tsv, "a") as f:
            f.write(f"{cid}\t{len(data)}\t{sha}\t{label}\tstegno-cf\t0\t{mime}\t{now}\t\n")


def deploy_worker():
    wenv = dict(os.environ)
    wenv.setdefault("SOPS_AGE_KEY_FILE", AGE_KEY)
    token = wenv.get("CLOUDFLARE_API_TOKEN") or sops_extract('["cloudflare"]["api_token"]')
    account = wenv.get("CLOUDFLARE_ACCOUNT_ID") or sops_extract('["cloudflare"]["account_id"]')
    wenv["CLOUDFLARE_API_TOKEN"] = token
    wenv["CLOUDFLARE_ACCOUNT_ID"] = account
    wrangler = shutil.which("wrangler") or str(pathlib.Path.home() / ".nix-profile/bin/wrangler")
    p = subprocess.run([wrangler, "deploy", "--config", "wrangler.toml"], cwd=str(CF), env=wenv,
                       capture_output=True, text=True)
    out = (p.stdout + p.stderr).replace(token, "<redacted>").replace(account, "<redacted>")
    if p.returncode != 0:
        sys.stderr.write(out[-2000:] + "\n")
        raise SystemExit(f"wrangler deploy failed with exit {p.returncode}")
    return [l for l in p.stdout.strip().splitlines() if l.strip()][-4:]


def verify_public(cid, path):
    url = f"{PUBLIC_BASE}/ipfs/{cid}"
    want = sha256_file(path)
    last = ""
    # A new Worker version can answer 403/404 for up to a minute while the
    # deployment propagates, so keep retrying for a while.
    for _ in range(24):
        try:
            with urllib.request.urlopen(url, timeout=120) as r:
                got = hashlib.sha256(r.read()).hexdigest()
            if got == want:
                return url
            last = f"sha mismatch {got}"
        except Exception as e:
            last = str(e)
        time.sleep(5)
    raise SystemExit(f"public verify failed for {url}: {last}")


def publish_store_path(out, work, token):
    out = out.rstrip("/")
    base = os.path.basename(out)
    if not os.path.isdir(out):
        raise SystemExit(f"not a directory: {out}")
    name = base.split("-", 1)[1] if len(base) > 33 and base[32] == "-" else base
    name = "-".join(name.split("-")[:-1]) if name.rsplit("-", 1)[-1][:1].isdigit() else name
    nar = subprocess.check_output(["nix", "hash", "path", "--base32", out], text=True).strip()
    tar = pathlib.Path(work) / f"{name}-{nar}.tar.gz"
    subprocess.run(
        ["bash", "-c", f"tar -C {pathlib.Path(out).parent} --sort=name --mtime='@0' "
                       f"--owner=0 --group=0 --numeric-owner -cf - {base} | gzip -n > {tar}"],
        check=True)
    cid = ipfs_put(tar, token)
    worker_put(cid, tar, tar.name, "application/gzip")
    return {
        "name": name,
        "store_path": out,
        "nar_hash": nar,
        "file": tar.name,
        "bytes": tar.stat().st_size,
        "sha256": sha256_file(tar),
        "cid": cid,
        "url": f"{PUBLIC_BASE}/ipfs/{cid}",
    }


def main():
    outs = sys.argv[1:]
    if not outs:
        print(__doc__)
        return 2
    token = ipfs_token()
    work = tempfile.mkdtemp(prefix="stegno-ipfs-")
    entries = [publish_store_path(o, work, token) for o in outs]
    for e in entries:
        print(f"ipfs {e['cid']} -> {e['name']} ({e['bytes']} B)", flush=True)
    manifest_path = pathlib.Path(__file__).resolve().parent.parent / "nix-packages-ipfs.json"
    doc = {
        "name": "stegno-cf",
        "version": "0.1.0",
        "published": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "public_base": PUBLIC_BASE,
        "packages": entries,
    }
    manifest_path.write_text(json.dumps(doc, indent=2) + "\n")
    mcid = ipfs_put(manifest_path, token)
    worker_put(mcid, manifest_path, manifest_path.name, "application/json")
    print(f"manifest cid {mcid} -> {PUBLIC_BASE}/ipfs/{mcid}", flush=True)
    print("deploying ipfs-public Worker...", flush=True)
    print("\n".join(deploy_worker()), flush=True)
    for e in entries:
        print("OK", verify_public(e["cid"], pathlib.Path(work) / e["file"]), flush=True)
    print("OK", verify_public(mcid, manifest_path), flush=True)
    shutil.rmtree(work, ignore_errors=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
