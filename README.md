# stegno-cf — Stegno carrier studio

Public browser site and Cloudflare Worker for the SG v2 DCT-QIM stego layer.
Generate a carrier image, decode one, post a carrier, and run a browser re-encode test.

- Site (Worker): https://stegno-web.jmikedupont2.workers.dev/
- Microsite: https://kant-zk-relay-wasm.jmikedupont2.workers.dev/microsite/stegno-layer/
- Posted fungus carrier: https://stegno-web.jmikedupont2.workers.dev/s/64f2dde6f73f46d0

## What it does

- **Codec:** SG v2 DCT-QIM in Rust, compiled to WASM (`wasm/src/lib.rs` → `public/stegno_wasm.wasm`).
  Key `0xDA51C0DE20260317`, JPEG quality 90, contrast blend 0.85.
- **Step 1 — generate:** pick, drop, or paste (Ctrl+V) a cover image, choose a payload, and encode.
  The page saves JPEG and PNG, posts to the share store, or uploads to the local pastebin host.
- **Step 2 — decode:** drop, paste (Ctrl+V), choose a file, or load a share id / URL.
  It recovers the hidden payload and shows the image preview.
- **Step 3 — re-encode test:** runs browser canvas transforms (PNG, JPEG q90..q50, WebP,
  resize, crop, double JPEG) and decodes each result with WASM.
- **Worker routes:** `/api/health`, `POST /api/share`, `GET /api/share/<id>`, `GET /s/<id>`,
  `GET /api/relay?url=<public https image>`. Shares live in a Durable Object SQLite store.

## Files

- `public/` — site (`index.html`, `app.js`), WASM codec, sample images.
- `wasm/src/lib.rs` — Rust codec source (no_std, raw WASM exports).
- `worker.js` — Worker asset host, share store, relay, CORS.
- `wrangler.toml` — Worker name, account, Durable Object migration, assets binding.
- `deploy.py` — deploys the Worker with SOPS Cloudflare credentials (never prints secrets).

## Build the WASM codec

```sh
rustc --edition 2021 --target wasm32-unknown-unknown -O --crate-type cdylib \
  -C linker=/nix/store/1g02802lpaj3xi1ndr8krmn309cwrzin-lld-23.1.7/bin/wasm-ld \
  wasm/src/lib.rs -o public/stegno_wasm.wasm
```

## Deploy the Worker

```sh
python3 deploy.py
```

Needs `sops`, `age`, and `wrangler`. The script reads `cloudflare.api_token` and
`cloudflare.account_id` from the local SOPS registry and passes them as env vars.

## Nix packages

```sh
nix build .#stegno-wasm .#stegno-site .#stegno-worker --no-link --print-out-paths
```

- `stegno-wasm` — `stegno_wasm.wasm`, built from `wasm/src/lib.rs` with nixpkgs `rustc` and `lld`.
- `stegno-site` — static site bundle: `index.html`, `app.js`, sample images, and the WASM codec.
- `stegno-worker` — Worker deploy bundle: `worker.js`, `wrangler.toml`, `deploy.py`, and `public/`.

## IPFS packages (Nix outputs)

Each store output is packed as a deterministic tar.gz (zero mtimes, sorted, `gzip -n`),
added to IPFS as one raw CIDv1 block, and published on the public `ipfs-public` Worker.
The manifest is in [`nix-packages-ipfs.json`](nix-packages-ipfs.json) and on IPFS:
<https://ipfs-public.jmikedupont2.workers.dev/ipfs/bafkreie2b45xyc6unp23bf34unuzuul7l5srhj3imkqlefw4g6usdd6a2q>

| Package | CID | Public URL |
|---|---|---|
| `stegno-wasm` | `bafkreiawfrwp2alziqjxsmvmqkuyaqcykthikvuvgg7uzuxhnlpp7inggu` | https://ipfs-public.jmikedupont2.workers.dev/ipfs/bafkreiawfrwp2alziqjxsmvmqkuyaqcykthikvuvgg7uzuxhnlpp7inggu |
| `stegno-site` | `bafkreib2ouzpetmw3xzxlqgueot5zr6oshgi73sqfpsa7ncfrs3wbuk6zy` | https://ipfs-public.jmikedupont2.workers.dev/ipfs/bafkreib2ouzpetmw3xzxlqgueot5zr6oshgi73sqfpsa7ncfrs3wbuk6zy |
| `stegno-worker` | `bafkreibi3ieeopri43kecdo5cblqreicraku7et5p663xyvsoq3erijqoi` | https://ipfs-public.jmikedupont2.workers.dev/ipfs/bafkreibi3ieeopri43kecdo5cblqreicraku7et5p663xyvsoq3erijqoi |

Re-publish with:

```sh
python3 scripts/publish-nix-ipfs.py $(nix build .#stegno-wasm .#stegno-site .#stegno-worker --no-link --print-out-paths)
```
