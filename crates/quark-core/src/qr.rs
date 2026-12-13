//! Minimal pure-Rust ISO/IEC 18004 Byte-mode QR Code SVG encoder (Versions 1..=12, ECC-L).
//! Zero external dependencies; renders offline SVG suitable for strict CSP `data:image/svg+xml`.

const VERSION_CAP_L: [usize; 12] = [17, 32, 53, 78, 106, 134, 154, 192, 230, 271, 321, 367];
const VERSION_TOTAL_CW: [usize; 12] = [26, 44, 70, 100, 134, 172, 196, 242, 292, 346, 404, 466];
// (ec_codewords_per_block, blocks_g1, data_cw_g1, blocks_g2, data_cw_g2) for ECC-L
const VERSION_EC_L: [(usize, usize, usize, usize, usize); 12] = [
    (7, 1, 19, 0, 0),
    (10, 1, 34, 0, 0),
    (15, 1, 55, 0, 0),
    (20, 1, 80, 0, 0),
    (26, 1, 108, 0, 0),
    (18, 2, 68, 0, 0),
    (20, 2, 78, 0, 0),
    (24, 2, 97, 0, 0),
    (30, 2, 116, 0, 0),
    (18, 2, 68, 2, 69),
    (20, 4, 81, 0, 0),
    (24, 2, 92, 2, 93),
];

const ALIGN_POS: [&[usize]; 12] = [
    &[],
    &[6, 18],
    &[6, 22],
    &[6, 26],
    &[6, 30],
    &[6, 34],
    &[6, 22, 38],
    &[6, 24, 42],
    &[6, 26, 46],
    &[6, 28, 50],
    &[6, 30, 54],
    &[6, 32, 58],
];

const VERSION_INFO_BITS: [u32; 6] = [
    0x07C94, 0x085BC, 0x09A99, 0x0A4D3, 0x0BBF6, 0x0C762,
];

fn gf_mul(mut x: u8, mut y: u8) -> u8 {
    let mut z = 0u8;
    for _ in 0..8 {
        if (y & 1) != 0 {
            z ^= x;
        }
        let hi = (x & 0x80) != 0;
        x <<= 1;
        if hi {
            x ^= 0x1D;
        }
        y >>= 1;
    }
    z
}

fn rs_generator(degree: usize) -> Vec<u8> {
    let mut g = vec![0u8; degree + 1];
    g[degree] = 1;
    let mut root = 1u8;
    for _ in 0..degree {
        for j in 0..degree {
            g[j] = gf_mul(g[j], root) ^ g[j + 1];
        }
        g[degree] = gf_mul(g[degree], root);
        root = gf_mul(root, 2);
    }
    g
}

fn rs_remainder(data: &[u8], degree: usize) -> Vec<u8> {
    let g = rs_generator(degree);
    let mut rem = vec![0u8; degree];
    for &b in data {
        let factor = b ^ rem[0];
        rem.rotate_left(1);
        rem[degree - 1] = 0;
        for (r, &coef) in rem.iter_mut().zip(g.iter()) {
            *r ^= gf_mul(coef, factor);
        }
    }
    rem
}

fn encode_data_codewords(payload: &[u8], version: usize, total_data_cw: usize) -> Vec<u8> {
    let mut bits = Vec::with_capacity(total_data_cw * 8);
    let push_bits = |bits: &mut Vec<u8>, val: u32, len: usize| {
        for i in (0..len).rev() {
            bits.push(((val >> i) & 1) as u8);
        }
    };
    push_bits(&mut bits, 0b0100, 4); // Byte mode
    let count_bits = if version <= 9 { 8 } else { 16 };
    push_bits(&mut bits, payload.len() as u32, count_bits);
    for &b in payload {
        push_bits(&mut bits, u32::from(b), 8);
    }
    let cap_bits = total_data_cw * 8;
    let term = 4.min(cap_bits.saturating_sub(bits.len()));
    push_bits(&mut bits, 0, term);
    while !bits.len().is_multiple_of(8) {
        bits.push(0);
    }
    let mut out = Vec::with_capacity(total_data_cw);
    for chunk in bits.as_chunks::<8>().0 {
        let mut byte = 0u8;
        for &bit in chunk {
            byte = (byte << 1) | bit;
        }
        out.push(byte);
    }
    let mut pad_toggle = false;
    while out.len() < total_data_cw {
        out.push(if pad_toggle { 0x11 } else { 0xEC });
        pad_toggle = !pad_toggle;
    }
    out
}

fn interleave_codewords(data_cw: &[u8], version: usize) -> Vec<u8> {
    let (ec_len, g1_blocks, g1_cw, g2_blocks, g2_cw) = VERSION_EC_L[version - 1];
    let mut blocks: Vec<&[u8]> = Vec::with_capacity(g1_blocks + g2_blocks);
    let mut ec_blocks: Vec<Vec<u8>> = Vec::with_capacity(g1_blocks + g2_blocks);
    let mut off = 0;
    for _ in 0..g1_blocks {
        let b = &data_cw[off..off + g1_cw];
        off += g1_cw;
        ec_blocks.push(rs_remainder(b, ec_len));
        blocks.push(b);
    }
    for _ in 0..g2_blocks {
        let b = &data_cw[off..off + g2_cw];
        off += g2_cw;
        ec_blocks.push(rs_remainder(b, ec_len));
        blocks.push(b);
    }
    let max_data = g1_cw.max(g2_cw);
    let mut out = Vec::with_capacity(VERSION_TOTAL_CW[version - 1]);
    for i in 0..max_data {
        for b in &blocks {
            if i < b.len() {
                out.push(b[i]);
            }
        }
    }
    for i in 0..ec_len {
        for ec in &ec_blocks {
            out.push(ec[i]);
        }
    }
    out
}

fn build_matrix(version: usize, codewords: &[u8]) -> (usize, Vec<bool>) {
    let size = version * 4 + 17;
    let mut mods = vec![false; size * size];
    let mut is_fn = vec![false; size * size];
    fn set_fn(mods: &mut [bool], is_fn: &mut [bool], size: usize, r: usize, c: usize, dark: bool) {
        mods[r * size + c] = dark;
        is_fn[r * size + c] = true;
    }

    // Finder patterns + separators
    for &(fr, fc) in &[(0usize, 0usize), (0, size - 7), (size - 7, 0)] {
        for dr in -1isize..=7 {
            for dc in -1isize..=7 {
                let r = fr as isize + dr;
                let c = fc as isize + dc;
                if r < 0 || c < 0 || r >= size as isize || c >= size as isize {
                    continue;
                }
                let in_outer = (0..=6).contains(&dr) && (0..=6).contains(&dc);
                let dark = in_outer
                    && (dr == 0
                        || dr == 6
                        || dc == 0
                        || dc == 6
                        || ((2..=4).contains(&dr) && (2..=4).contains(&dc)));
                set_fn(&mut mods, &mut is_fn, size, r as usize, c as usize, dark);
            }
        }
    }

    // Timing patterns
    for i in 8..(size - 8) {
        let dark = i.is_multiple_of(2);
        set_fn(&mut mods, &mut is_fn, size, 6, i, dark);
        set_fn(&mut mods, &mut is_fn, size, i, 6, dark);
    }

    // Alignment patterns
    let pos = ALIGN_POS[version - 1];
    for &ar in pos {
        for &ac in pos {
            if is_fn[ar * size + ac] {
                continue;
            }
            for dr in -2isize..=2 {
                for dc in -2isize..=2 {
                    let dist = dr.abs().max(dc.abs());
                    let dark = dist != 1;
                    set_fn(
                        &mut mods,
                        &mut is_fn,
                        size,
                        (ar as isize + dr) as usize,
                        (ac as isize + dc) as usize,
                        dark,
                    );
                }
            }
        }
    }

    // Reserve format info + dark module
    for i in 0..9 {
        if i != 6 {
            is_fn[8 * size + i] = true;
            is_fn[i * size + 8] = true;
        }
    }
    for i in 0..8 {
        is_fn[8 * size + (size - 1 - i)] = true;
        is_fn[(size - 1 - i) * size + 8] = true;
    }
    set_fn(&mut mods, &mut is_fn, size, size - 8, 8, true);

    // Version info for versions 7..=12
    if version >= 7 {
        let vbits = VERSION_INFO_BITS[version - 7];
        for i in 0..18 {
            let dark = ((vbits >> i) & 1) != 0;
            let a = size - 11 + (i % 3);
            let b = i / 3;
            set_fn(&mut mods, &mut is_fn, size, a, b, dark);
            set_fn(&mut mods, &mut is_fn, size, b, a, dark);
        }
    }

    // Place data bits in upward/downward zigzag
    let mut bit_idx = 0usize;
    let total_bits = codewords.len() * 8;
    let mut right = size as isize - 1;
    let mut upward = true;
    while right >= 1 {
        if right == 6 {
            right -= 1;
        }
        for step in 0..size {
            let r = if upward { size - 1 - step } else { step };
            for dx in 0..2 {
                let c = (right - dx) as usize;
                if is_fn[r * size + c] {
                    continue;
                }
                let dark = if bit_idx < total_bits {
                    let byte = codewords[bit_idx / 8];
                    let bit = (byte >> (7 - (bit_idx % 8))) & 1;
                    bit_idx += 1;
                    bit != 0
                } else {
                    false
                };
                // Mask 0: (r + c) % 2 == 0
                mods[r * size + c] = if (r + c).is_multiple_of(2) { !dark } else { dark };
            }
        }
        right -= 2;
        upward = !upward;
    }

    // Format info for ECC-L (01) + Mask 0 (000) -> 0b01000 -> BCH+XOR = 0x77C4
    let fmt: u16 = 0x77C4;
    for i in 0..15 {
        let dark = ((fmt >> i) & 1) != 0;
        let (r1, c1) = match i {
            0..=5 => (8, i),
            6 => (8, 7),
            7 => (8, 8),
            8 => (7, 8),
            _ => (14 - i, 8),
        };
        mods[r1 * size + c1] = dark;
        let (r2, c2) = if i < 8 {
            (size - 1 - i, 8)
        } else {
            (8, size - 15 + i)
        };
        mods[r2 * size + c2] = dark;
    }

    (size, mods)
}

pub fn render_svg(payload: &str) -> Result<String, &'static str> {
    let bytes = payload.as_bytes();
    let version = VERSION_CAP_L
        .iter()
        .position(|&cap| bytes.len() <= cap)
        .map(|i| i + 1)
        .ok_or("QR payload too long")?;
    let (_, g1_b, g1_cw, g2_b, g2_cw) = VERSION_EC_L[version - 1];
    let data_cw = encode_data_codewords(bytes, version, g1_b * g1_cw + g2_b * g2_cw);
    let full_cw = interleave_codewords(&data_cw, version);
    let (size, mods) = build_matrix(version, &full_cw);
    let border = 4usize;
    let total = size + border * 2;
    let mut path = String::with_capacity(size * size * 8);
    for r in 0..size {
        for c in 0..size {
            if mods[r * size + c] {
                use std::fmt::Write;
                let _ = write!(path, "M{},{}h1v1h-1z", c + border, r + border);
            }
        }
    }
    Ok(format!(
        "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 {total} {total}\" shape-rendering=\"crispEdges\"><rect width=\"{total}\" height=\"{total}\" fill=\"#fff\"/><path d=\"{path}\" fill=\"#111\"/></svg>"
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn small_payload_matches_version1_remainder() {
        let svg = render_svg("https://quark.cn").unwrap();
        assert!(svg.contains("viewBox=\"0 0 29 29\""));
        assert!(svg.contains("<path d=\""));
    }

    #[test]
    fn encodes_quark_scan_url_with_valid_finder_corners() {
        let url = "https://su.quark.cn/1_uNQL3?uc_param_str=dsdnfrpfbivesscpgimibtbmnijblauputogpintnwktprchmt&token=abcdef1234567890&client_id=640&ssb=weblogin";
        let svg = render_svg(url).unwrap();
        assert!(svg.starts_with("<svg xmlns=\"http://www.w3.org/2000/svg\""));
        assert!(svg.ends_with("</svg>"));
        assert!(svg.contains("M4,4h1v1h-1z"));
    }
}
