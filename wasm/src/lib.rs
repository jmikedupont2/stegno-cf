//! SG v2 DCT-QIM stego codec as a standalone WASM module (no wasm-bindgen).
//!
//! Mirrors `dq.py` / pastebin `src/plugins/stegno.rs`:
//! 8x8 luma DCT, QIM on positions (1,2),(2,1),(2,2),(3,1), Hamming(7,4),
//! CRC-16, keyed XorShift64 block permutation, "SG" v2 framing.
//!
//! Raw exports:
//!   alloc(len) -> ptr
//!   dealloc(ptr, len)
//!   capacity(w, h) -> bytes (including 7-byte header)
//!   encode(payload_ptr, payload_len, rgb_ptr, w, h, key_lo, key_hi, quality) -> 0 | <0
//!       mutates rgb_ptr in place (w*h*3 RGB bytes)
//!   decode(rgb_ptr, w, h, key_lo, key_hi, quality, out_ptr, out_cap) -> payload len | <0

const MAGIC: [u8; 2] = *b"SG";
const VERSION: u8 = 2;
const HEADER_LEN: usize = 7;
const BITS_PER_BYTE: usize = 14;
const DQ_POS: [(usize, usize); 4] = [(1, 2), (2, 1), (2, 2), (3, 1)];

struct Matrices {
    m: [[f32; 8]; 8],
    im: [[f32; 8]; 8],
}

fn matrices() -> &'static Matrices {
    use std::sync::OnceLock;
    static M: OnceLock<Matrices> = OnceLock::new();
    M.get_or_init(|| {
        let mut m = [[0f32; 8]; 8];
        let mut im = [[0f32; 8]; 8];
        for k in 0..8 {
            let scale = if k == 0 { (0.5f64).sqrt() } else { 1.0 };
            for n in 0..8 {
                let angle = std::f64::consts::PI * ((2 * n + 1) * k) as f64 / 16.0;
                m[k][n] = (0.5 * scale * angle.cos()) as f32;
                im[n][k] = (0.5 * scale * angle.cos()) as f32;
            }
        }
        Matrices { m, im }
    })
}

fn crc16(data: &[u8]) -> u16 {
    let mut crc: u16 = 0xFFFF;
    for &b in data {
        crc ^= (b as u16) << 8;
        for _ in 0..8 {
            crc = if crc & 0x8000 != 0 {
                (crc << 1) ^ 0x1021
            } else {
                crc << 1
            };
        }
    }
    crc
}

fn ham_enc_nibble(n: u8) -> [u8; 7] {
    let d0 = (n >> 3) & 1;
    let d1 = (n >> 2) & 1;
    let d2 = (n >> 1) & 1;
    let d3 = n & 1;
    [d0, d1, d2, d3, d0 ^ d1 ^ d3, d0 ^ d2 ^ d3, d1 ^ d2 ^ d3]
}

fn ham_dec_codeword(c: &[u8; 7]) -> u8 {
    let mut c = *c;
    let s0 = c[4] ^ c[0] ^ c[1] ^ c[3];
    let s1 = c[5] ^ c[0] ^ c[2] ^ c[3];
    let s2 = c[6] ^ c[1] ^ c[2] ^ c[3];
    let syn = (s0 << 2) | (s1 << 1) | s2;
    let flip = match syn {
        6 => Some(0),
        5 => Some(1),
        3 => Some(2),
        7 => Some(3),
        4 => Some(4),
        2 => Some(5),
        1 => Some(6),
        _ => None,
    };
    if let Some(i) = flip {
        c[i] ^= 1;
    }
    (c[0] << 3) | (c[1] << 2) | (c[2] << 1) | c[3]
}

fn ham_encode(data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(data.len() * BITS_PER_BYTE);
    for &b in data {
        out.extend_from_slice(&ham_enc_nibble((b >> 4) & 0xF));
        out.extend_from_slice(&ham_enc_nibble(b & 0xF));
    }
    out
}

fn ham_decode(bits: &[u8], num_bytes: usize) -> Option<Vec<u8>> {
    if bits.len() < num_bytes * BITS_PER_BYTE {
        return None;
    }
    let mut out = Vec::with_capacity(num_bytes);
    for i in 0..num_bytes {
        let base = i * BITS_PER_BYTE;
        let mut hi = [0u8; 7];
        let mut lo = [0u8; 7];
        hi.copy_from_slice(&bits[base..base + 7]);
        lo.copy_from_slice(&bits[base + 7..base + 14]);
        out.push((ham_dec_codeword(&hi) << 4) | ham_dec_codeword(&lo));
    }
    Some(out)
}

fn order(num_blocks: usize, key: u64) -> Vec<usize> {
    let mut idx: Vec<usize> = (0..num_blocks).collect();
    let mut state: u64 = if key != 0 { key } else { 0x9E37_79B9_7F4A_7C15 };
    let mut next_u64 = || {
        let mut x = state;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        state = x;
        x
    };
    if idx.len() < 2 {
        return idx;
    }
    for i in (1..idx.len()).rev() {
        let j = if i + 1 <= 1 {
            0
        } else {
            (next_u64() % (i as u64 + 1)) as usize
        };
        idx.swap(i, j);
    }
    idx
}

fn step(pos: (usize, usize), quality: u32) -> f32 {
    let base = match pos {
        (1, 2) => 18.0f32,
        (2, 1) => 18.0f32,
        (2, 2) => 22.0f32,
        (3, 1) => 24.0f32,
        _ => 20.0f32,
    };
    let js = if quality == 0 {
        5000.0f32
    } else if quality <= 49 {
        5000.0 / quality as f32
    } else if quality <= 99 {
        (200 - 2 * quality) as f32
    } else {
        1.0
    };
    (base * (js / 20.0).max(1.0)).clamp(12.0, 48.0)
}

fn embed_coeff(coeff: f32, bit: u8, st: f32) -> f32 {
    let q = (coeff / st).round_ties_even() as i64;
    let ok = (q & 1) == bit as i64;
    if ok {
        return q as f32 * st;
    }
    let up = q + 1;
    let dn = q - 1;
    let up_ok = (up & 1) == bit as i64;
    let dn_ok = (dn & 1) == bit as i64;
    let dval = {
        let d_dn = (coeff - dn as f32 * st).abs();
        let d_up = (coeff - up as f32 * st).abs();
        if d_dn <= d_up {
            dn as f32 * st
        } else {
            up as f32 * st
        }
    };
    if dn_ok && up_ok {
        dval
    } else if dn_ok {
        dn as f32 * st
    } else if up_ok {
        up as f32 * st
    } else {
        q as f32 * st
    }
}

fn dct2d(block: &[[f32; 8]; 8]) -> [[f32; 8]; 8] {
    let m = &matrices().m;
    let mut tmp = [[0f32; 8]; 8];
    for i in 0..8 {
        for k in 0..8 {
            let mut s = 0f32;
            for j in 0..8 {
                s += m[i][j] * block[j][k];
            }
            tmp[i][k] = s;
        }
    }
    let mut out = [[0f32; 8]; 8];
    for i in 0..8 {
        for l in 0..8 {
            let mut s = 0f32;
            for k in 0..8 {
                s += tmp[i][k] * m[l][k];
            }
            out[i][l] = s;
        }
    }
    out
}

fn idct2d(dct: &[[f32; 8]; 8]) -> [[f32; 8]; 8] {
    let im = &matrices().im;
    let mut tmp = [[0f32; 8]; 8];
    for i in 0..8 {
        for k in 0..8 {
            let mut s = 0f32;
            for j in 0..8 {
                s += im[i][j] * dct[j][k];
            }
            tmp[i][k] = s;
        }
    }
    let mut out = [[0f32; 8]; 8];
    for i in 0..8 {
        for l in 0..8 {
            let mut s = 0f32;
            for k in 0..8 {
                s += tmp[i][k] * im[l][k];
            }
            out[i][l] = s;
        }
    }
    out
}

fn framed(data: &[u8]) -> Option<Vec<u8>> {
    if data.len() > 0xFFFF {
        return None;
    }
    let mut out = Vec::with_capacity(HEADER_LEN + data.len());
    out.extend_from_slice(&MAGIC);
    out.push(VERSION);
    out.extend_from_slice(&crc16(data).to_be_bytes());
    out.extend_from_slice(&(data.len() as u16).to_be_bytes());
    out.extend_from_slice(data);
    Some(out)
}

fn parse_framed(full: &[u8]) -> Option<Vec<u8>> {
    if full.len() < HEADER_LEN || full[..2] != MAGIC || full[2] != VERSION {
        return None;
    }
    let crc = ((full[3] as u16) << 8) | full[4] as u16;
    let ln = ((full[5] as u16) << 8) | full[6] as u16;
    if full.len() < HEADER_LEN + ln as usize {
        return None;
    }
    let payload = &full[HEADER_LEN..HEADER_LEN + ln as usize];
    if crc != crc16(payload) {
        return None;
    }
    Some(payload.to_vec())
}

pub fn capacity(w: u32, h: u32) -> usize {
    if w < 8 || h < 8 || w % 8 != 0 || h % 8 != 0 {
        return 0;
    }
    ((w / 8) as usize) * ((h / 8) as usize) * DQ_POS.len() / BITS_PER_BYTE
}

fn luma_of(rgb: &[u8], w: usize, h: usize) -> Vec<f32> {
    let mut luma = vec![0f32; w * h];
    for i in 0..w * h {
        let r = rgb[i * 3] as f32;
        let g = rgb[i * 3 + 1] as f32;
        let b = rgb[i * 3 + 2] as f32;
        luma[i] = 0.299f32 * r + 0.587f32 * g + 0.114f32 * b;
    }
    luma
}

pub fn encode(data: &[u8], rgb: &mut [u8], w: u32, h: u32, key: u64, quality: u32) -> i32 {
    let (w, h) = (w as usize, h as usize);
    if w < 8 || h < 8 || w % 8 != 0 || h % 8 != 0 || rgb.len() < w * h * 3 {
        return -1;
    }
    let full = match framed(data) {
        Some(f) => f,
        None => return -3,
    };
    let ecc = ham_encode(&full);
    let bx = w / 8;
    let by = h / 8;
    let nb = bx * by;
    if ecc.len() > nb * DQ_POS.len() {
        return -2;
    }
    let luma = luma_of(rgb, w, h);
    let mut new_luma = luma.clone();
    let ord = order(nb, key);
    let mut rank = vec![0usize; nb];
    for (r, &bi) in ord.iter().enumerate() {
        rank[bi] = r;
    }
    for block_idx in 0..nb {
        let by_i = block_idx / bx;
        let bx_i = block_idx % bx;
        let mut block = [[0f32; 8]; 8];
        for r in 0..8 {
            for c in 0..8 {
                block[r][c] = luma[(by_i * 8 + r) * w + bx_i * 8 + c] - 128.0;
            }
        }
        let mut d = dct2d(&block);
        let base_bit = rank[block_idx] * DQ_POS.len();
        for (p, pos) in DQ_POS.iter().enumerate() {
            let bit_idx = base_bit + p;
            if bit_idx >= ecc.len() {
                break;
            }
            let st = step(*pos, quality);
            d[pos.0][pos.1] = embed_coeff(d[pos.0][pos.1], ecc[bit_idx], st);
        }
        let out = idct2d(&d);
        for r in 0..8 {
            for c in 0..8 {
                new_luma[(by_i * 8 + r) * w + bx_i * 8 + c] =
                    (out[r][c] + 128.0).clamp(0.0, 255.0);
            }
        }
    }
    // Apply luma back to pixels (same scalar algorithm as dq.py).
    for i in 0..w * h {
        let r0 = rgb[i * 3] as f32;
        let g0 = rgb[i * 3 + 1] as f32;
        let b0 = rgb[i * 3 + 2] as f32;
        let delta = new_luma[i] - luma[i];
        let g_raw = g0 + delta / 0.587f32;
        let g_new = g_raw.round_ties_even().clamp(0.0, 255.0);
        let g_rem = (g_raw - g_new) * 0.587f32;
        let mut r_out = r0;
        let mut b_out = b0;
        if g_rem.abs() > 0.25f32 {
            let denom = 0.299f32 + 0.114f32;
            let r_share = g_rem * (0.299f32 / denom);
            let b_share = g_rem * (0.114f32 / denom);
            r_out = (r0 + r_share / 0.299f32).round_ties_even().clamp(0.0, 255.0);
            b_out = (b0 + b_share / 0.114f32).round_ties_even().clamp(0.0, 255.0);
        }
        rgb[i * 3] = r_out.round_ties_even().clamp(0.0, 255.0) as u8;
        rgb[i * 3 + 1] = g_new.round_ties_even().clamp(0.0, 255.0) as u8;
        rgb[i * 3 + 2] = b_out.round_ties_even().clamp(0.0, 255.0) as u8;
    }
    0
}

pub fn decode(rgb: &[u8], w: u32, h: u32, key: u64, quality: u32) -> Option<Vec<u8>> {
    let (w, h) = (w as usize, h as usize);
    if w < 8 || h < 8 || w % 8 != 0 || h % 8 != 0 || rgb.len() < w * h * 3 {
        return None;
    }
    let bx = w / 8;
    let by = h / 8;
    let nb = bx * by;
    let luma = luma_of(rgb, w, h);
    let ord = order(nb, key);
    let mut rank = vec![0usize; nb];
    for (r, &bi) in ord.iter().enumerate() {
        rank[bi] = r;
    }
    let mut bits = vec![0u8; nb * DQ_POS.len()];
    for block_idx in 0..nb {
        let by_i = block_idx / bx;
        let bx_i = block_idx % bx;
        let mut block = [[0f32; 8]; 8];
        for r in 0..8 {
            for c in 0..8 {
                block[r][c] = luma[(by_i * 8 + r) * w + bx_i * 8 + c] - 128.0;
            }
        }
        let d = dct2d(&block);
        let base_bit = rank[block_idx] * DQ_POS.len();
        for (p, pos) in DQ_POS.iter().enumerate() {
            let st = step(*pos, quality);
            let q = (d[pos.0][pos.1] / st).round_ties_even() as i64;
            bits[base_bit + p] = (q & 1) as u8;
        }
    }
    let header_bits = HEADER_LEN * BITS_PER_BYTE;
    if bits.len() < header_bits {
        return None;
    }
    let header = ham_decode(&bits[..header_bits], HEADER_LEN)?;
    if header[..2] != MAGIC || header[2] != VERSION {
        return None;
    }
    let payload_len = ((header[5] as usize) << 8) | header[6] as usize;
    let full_len = HEADER_LEN + payload_len;
    if bits.len() < full_len * BITS_PER_BYTE {
        return None;
    }
    let full = ham_decode(&bits[..full_len * BITS_PER_BYTE], full_len)?;
    parse_framed(&full)
}

// ------------------------- raw WASM exports -------------------------

#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    let mut v = Vec::<u8>::with_capacity(len);
    let p = v.as_mut_ptr();
    std::mem::forget(v);
    p
}

#[no_mangle]
pub unsafe extern "C" fn dealloc(ptr: *mut u8, len: usize) {
    if !ptr.is_null() && len > 0 {
        drop(Vec::from_raw_parts(ptr, 0, len));
    }
}

#[no_mangle]
pub extern "C" fn capacity_wasm(w: u32, h: u32) -> u32 {
    capacity(w, h) as u32
}

#[no_mangle]
pub unsafe extern "C" fn encode_wasm(
    payload_ptr: *const u8,
    payload_len: usize,
    rgb_ptr: *mut u8,
    w: u32,
    h: u32,
    key_lo: u32,
    key_hi: u32,
    quality: u32,
) -> i32 {
    let key = ((key_hi as u64) << 32) | key_lo as u64;
    if payload_ptr.is_null() || rgb_ptr.is_null() {
        return -1;
    }
    let payload = std::slice::from_raw_parts(payload_ptr, payload_len);
    let n = (w as usize).saturating_mul(h as usize).saturating_mul(3);
    let rgb = std::slice::from_raw_parts_mut(rgb_ptr, n);
    encode(payload, rgb, w, h, key, quality)
}

#[no_mangle]
pub unsafe extern "C" fn decode_wasm(
    rgb_ptr: *const u8,
    w: u32,
    h: u32,
    key_lo: u32,
    key_hi: u32,
    quality: u32,
    out_ptr: *mut u8,
    out_cap: usize,
) -> i32 {
    let key = ((key_hi as u64) << 32) | key_lo as u64;
    if rgb_ptr.is_null() || out_ptr.is_null() {
        return -1;
    }
    let n = (w as usize).saturating_mul(h as usize).saturating_mul(3);
    let rgb = std::slice::from_raw_parts(rgb_ptr, n);
    let payload = match decode(rgb, w, h, key, quality) {
        Some(p) => p,
        None => return -1,
    };
    if payload.len() > out_cap {
        return -2;
    }
    std::ptr::copy_nonoverlapping(payload.as_ptr(), out_ptr, payload.len());
    payload.len() as i32
}
