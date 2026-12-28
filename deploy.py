#!/usr/bin/env python3
"""Deploy the stegno-web Worker with SOPS Cloudflare credentials.

The token and account id are passed to wrangler through env only and are
redacted from all output. Usage: python3 deploy.py [--dir DIR]
"""
import argparse
import os
import pathlib
import shutil
import subprocess
import sys

HERE = pathlib.Path(__file__).resolve().parent
REGISTRY = "/mnt/data1/kant/pastebin/.sops/registry.sops.yaml"
AGE_KEY = str(pathlib.Path.home() / ".config/sops/age/keys.txt")


def sops_extract(field):
    env = dict(os.environ)
    env.setdefault("SOPS_AGE_KEY_FILE", AGE_KEY)
    proc = subprocess.run(
        ["sops", "-d", "--extract", f'["cloudflare"]["{field}"]', REGISTRY],
        capture_output=True, text=True, env=env, check=False,
    )
    if proc.returncode != 0:
        raise SystemExit(f"sops extract {field} failed: {proc.stderr.strip()[-300:]}")
    value = proc.stdout.strip()
    if value.startswith('"'):
        value = value.strip('"')
    if not value:
        raise SystemExit(f"sops extract {field} empty")
    return value


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dir", type=pathlib.Path, default=HERE)
    ap.add_argument("--wrangler", default=None)
    args = ap.parse_args()
    wrangler = args.wrangler or shutil.which("wrangler") or str(pathlib.Path.home() / ".nix-profile/bin/wrangler")
    token = os.environ.get("CLOUDFLARE_API_TOKEN") or sops_extract("api_token")
    account = os.environ.get("CLOUDFLARE_ACCOUNT_ID") or sops_extract("account_id")
    env = dict(os.environ)
    env["CLOUDFLARE_API_TOKEN"] = token
    env["CLOUDFLARE_ACCOUNT_ID"] = account
    if pathlib.Path(AGE_KEY).is_file():
        env.setdefault("SOPS_AGE_KEY_FILE", AGE_KEY)
    proc = subprocess.run([wrangler, "deploy"], cwd=str(args.dir), env=env,
                          capture_output=True, text=True, check=False)
    out = (proc.stdout + proc.stderr).replace(token, "<redacted>").replace(account, "<redacted>")
    print(out.strip())
    if proc.returncode != 0:
        raise SystemExit(proc.returncode)


if __name__ == "__main__":
    sys.exit(main())
