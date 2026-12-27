//! Cross-platform window unread badge renderer and dispatcher.
//!
//! macOS uses Tauri's native Dock `set_badge_count`, while Windows 10/11 renders a crisp
//! 32x32 RGBA red numeric badge (`1`–`9` or `9+`) via `Window::set_overlay_icon`.

/// Pixel width and height of the rendered Windows taskbar overlay badge icon.
pub const BADGE_ICON_SIZE: u32 = 32;

const CIRCLE_CENTER: f32 = 16.0;
const OUTER_RADIUS: f32 = 15.0;
const INNER_RADIUS: f32 = 14.0;
const FILL_RGB: [u8; 3] = [229, 57, 53]; // #E53935
const BORDER_RGB: [u8; 3] = [183, 28, 28]; // #B71C1C
const GLYPH_RGBA: [u8; 4] = [255, 255, 255, 255];

/// Compact unread badge state shown on the Windows taskbar overlay icon.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BadgeLabel {
    /// Exact unread count for `1..=9`.
    Digit(u8),
    /// Saturated unread indicator for `10` or more unread items (`9+`).
    NinePlus,
}

/// Map a raw unread total to its Windows taskbar overlay badge label (`None` clears the badge).
pub fn badge_label(total_unread: u64) -> Option<BadgeLabel> {
    match total_unread {
        0 => None,
        1..=9 => Some(BadgeLabel::Digit(total_unread as u8)),
        _ => Some(BadgeLabel::NinePlus),
    }
}

/// 5x7 bold bitmap patterns for digits `1`..=`9` (bit 4 is leftmost column, bit 0 is rightmost).
const DIGIT_GLYPHS_5X7: [[u8; 7]; 9] = [
    // 1
    [0b00100, 0b01100, 0b10100, 0b00100, 0b00100, 0b00100, 0b11111],
    // 2
    [0b01110, 0b10001, 0b00001, 0b00110, 0b01000, 0b10000, 0b11111],
    // 3
    [0b01110, 0b10001, 0b00001, 0b00110, 0b00001, 0b10001, 0b01110],
    // 4
    [0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010],
    // 5
    [0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110],
    // 6
    [0b01110, 0b10000, 0b11110, 0b10001, 0b10001, 0b10001, 0b01110],
    // 7
    [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000],
    // 8
    [0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110],
    // 9
    [0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b10001, 0b01110],
];

/// Compact 3x5 bold `+` bitmap for `9+` (bit 2 is leftmost column, bit 0 is rightmost).
const PLUS_GLYPH_3X5: [u8; 5] = [0b000, 0b010, 0b111, 0b010, 0b000];

fn draw_scaled_bitmap(
    rgba: &mut [u8],
    size: u32,
    rows: &[u8],
    cols: u32,
    x0: u32,
    y0: u32,
    scale: u32,
) {
    for (row_idx, &bits) in rows.iter().enumerate() {
        for col_idx in 0..cols {
            let bit_pos = cols - 1 - col_idx;
            if (bits >> bit_pos) & 1 == 0 {
                continue;
            }
            for dy in 0..scale {
                for dx in 0..scale {
                    let px = x0 + col_idx * scale + dx;
                    let py = y0 + (row_idx as u32) * scale + dy;
                    if px < size && py < size {
                        let offset = ((py * size + px) * 4) as usize;
                        rgba[offset..offset + 4].copy_from_slice(&GLYPH_RGBA);
                    }
                }
            }
        }
    }
}

/// Render a 32x32 anti-aliased RGBA red circular unread badge for `total_unread`.
///
/// Returns `None` when `total_unread == 0` so callers can clear the taskbar overlay icon.
pub fn render_taskbar_badge_rgba(total_unread: u64) -> Option<(Vec<u8>, u32, u32)> {
    let label = badge_label(total_unread)?;
    let size = BADGE_ICON_SIZE;
    let mut rgba = vec![0u8; (size * size * 4) as usize];

    // 4x4 supersampled circle in [0.0, 32.0] cell space centered at (16.0, 16.0) for 4-quadrant symmetry.
    for y in 0..size {
        for x in 0..size {
            let mut inside_outer = 0u32;
            let mut r_sum = 0u32;
            let mut g_sum = 0u32;
            let mut b_sum = 0u32;
            for sy in 0..4 {
                let sample_y = (y as f32) + (sy as f32 + 0.5) / 4.0;
                let dy = sample_y - CIRCLE_CENTER;
                for sx in 0..4 {
                    let sample_x = (x as f32) + (sx as f32 + 0.5) / 4.0;
                    let dx = sample_x - CIRCLE_CENTER;
                    let dist = (dx * dx + dy * dy).sqrt();
                    if dist <= OUTER_RADIUS {
                        inside_outer += 1;
                        let rgb = if dist <= INNER_RADIUS {
                            FILL_RGB
                        } else {
                            BORDER_RGB
                        };
                        r_sum += rgb[0] as u32;
                        g_sum += rgb[1] as u32;
                        b_sum += rgb[2] as u32;
                    }
                }
            }
            if inside_outer > 0 {
                let offset = ((y * size + x) * 4) as usize;
                rgba[offset] = ((r_sum + inside_outer / 2) / inside_outer) as u8;
                rgba[offset + 1] = ((g_sum + inside_outer / 2) / inside_outer) as u8;
                rgba[offset + 2] = ((b_sum + inside_outer / 2) / inside_outer) as u8;
                rgba[offset + 3] = ((inside_outer * 255 + 8) / 16) as u8;
            }
        }
    }

    match label {
        BadgeLabel::Digit(d) => {
            // 5x7 at 3x3 scale = 15x21 centered at x in [8, 23), y in [5, 26).
            draw_scaled_bitmap(
                &mut rgba,
                size,
                &DIGIT_GLYPHS_5X7[(d - 1) as usize],
                5,
                8,
                5,
                3,
            );
        }
        BadgeLabel::NinePlus => {
            // Even-aligned 2x2 strokes so 100% DPI 2:1 downsampling to 16x16 stays razor-sharp:
            // '9' (5x7 -> 10x14) at x in [6, 16), y in [8, 22); 2px gap; '+' (3x5 -> 6x10) at x in [18, 24), y in [10, 20).
            draw_scaled_bitmap(&mut rgba, size, &DIGIT_GLYPHS_5X7[8], 5, 6, 8, 2);
            draw_scaled_bitmap(&mut rgba, size, &PLUS_GLYPH_3X5, 3, 18, 10, 2);
        }
    }

    Some((rgba, size, size))
}

/// Apply or clear the unread count badge on the main Tauri window for the current OS.
pub fn apply_window_unread_badge(win: &tauri::Window, total_unread: u64) {
    #[cfg(target_os = "windows")]
    {
        let icon = render_taskbar_badge_rgba(total_unread)
            .map(|(rgba, width, height)| tauri::image::Image::new_owned(rgba, width, height));
        let _ = win.set_overlay_icon(icon);
    }
    #[cfg(not(target_os = "windows"))]
    {
        let badge = if total_unread > 0 {
            Some(total_unread.min(i64::MAX as u64) as i64)
        } else {
            None
        };
        let _ = win.set_badge_count(badge);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    fn pixel(rgba: &[u8], x: u32, y: u32) -> [u8; 4] {
        let offset = ((y * BADGE_ICON_SIZE + x) * 4) as usize;
        [
            rgba[offset],
            rgba[offset + 1],
            rgba[offset + 2],
            rgba[offset + 3],
        ]
    }

    #[test]
    fn badge_label_maps_zero_single_digits_and_overflow() {
        assert_eq!(badge_label(0), None);
        for n in 1..=9u64 {
            assert_eq!(badge_label(n), Some(BadgeLabel::Digit(n as u8)));
        }
        assert_eq!(badge_label(10), Some(BadgeLabel::NinePlus));
        assert_eq!(badge_label(99), Some(BadgeLabel::NinePlus));
        assert_eq!(badge_label(u64::MAX), Some(BadgeLabel::NinePlus));
    }

    #[test]
    fn render_taskbar_badge_rgba_produces_symmetric_unclipped_exact_glyphs_for_all_states() {
        assert!(render_taskbar_badge_rgba(0).is_none());

        let mut distinct_buffers = HashSet::new();
        for count in 1..=10u64 {
            let (rgba, w, h) = render_taskbar_badge_rgba(count).expect("badge rendered");
            assert_eq!((w, h), (BADGE_ICON_SIZE, BADGE_ICON_SIZE));
            assert_eq!(rgba.len(), (BADGE_ICON_SIZE * BADGE_ICON_SIZE * 4) as usize);

            // All four outer corners must be fully transparent.
            for (cx, cy) in [(0, 0), (31, 0), (0, 31), (31, 31)] {
                assert_eq!(pixel(&rgba, cx, cy)[3], 0, "corner ({cx},{cy}) transparent");
            }

            // Outer circle alpha must be strictly symmetric across all 4 quadrants.
            for y in 0..16 {
                for x in 0..16 {
                    let a00 = pixel(&rgba, x, y)[3];
                    let a10 = pixel(&rgba, 31 - x, y)[3];
                    let a01 = pixel(&rgba, x, 31 - y)[3];
                    let a11 = pixel(&rgba, 31 - x, 31 - y)[3];
                    assert_eq!(a00, a10, "horizontal symmetry at ({x},{y})");
                    assert_eq!(a00, a01, "vertical symmetry at ({x},{y})");
                    assert_eq!(a00, a11, "diagonal symmetry at ({x},{y})");
                }
            }

            // Count red background pixels and ensure every white glyph pixel lies inside safe inner radius 13.5.
            let mut red_pixels = 0usize;
            let mut white_pixels = 0usize;
            for y in 0..BADGE_ICON_SIZE {
                for x in 0..BADGE_ICON_SIZE {
                    let p = pixel(&rgba, x, y);
                    if p == [FILL_RGB[0], FILL_RGB[1], FILL_RGB[2], 255] {
                        red_pixels += 1;
                    }
                    if p == GLYPH_RGBA {
                        white_pixels += 1;
                        let dx = (x as f32 + 0.5) - CIRCLE_CENTER;
                        let dy = (y as f32 + 0.5) - CIRCLE_CENTER;
                        let dist = (dx * dx + dy * dy).sqrt();
                        assert!(
                            dist <= 13.5,
                            "white glyph pixel ({x},{y}) for count={count} too close to circle edge (r={dist:.2})"
                        );
                    }
                }
            }
            assert!(red_pixels > 250, "expected solid red circle fill for count={count}");
            assert!(white_pixels >= 40, "expected legible white glyph for count={count}");

            // Exact bitmap cell verification so mirrored, missing, or shifted glyphs cannot pass.
            if count <= 9 {
                let pattern = &DIGIT_GLYPHS_5X7[(count - 1) as usize];
                for (row_idx, &bits) in pattern.iter().enumerate() {
                    for col_idx in 0..5u32 {
                        let expected_white = ((bits >> (4 - col_idx)) & 1) == 1;
                        let px = 8 + col_idx * 3 + 1;
                        let py = 5 + (row_idx as u32) * 3 + 1;
                        assert_eq!(
                            pixel(&rgba, px, py) == GLYPH_RGBA,
                            expected_white,
                            "digit {count} mismatch at cell ({col_idx},{row_idx})"
                        );
                    }
                }
            } else {
                for (row_idx, &bits) in DIGIT_GLYPHS_5X7[8].iter().enumerate() {
                    for col_idx in 0..5u32 {
                        let expected_white = ((bits >> (4 - col_idx)) & 1) == 1;
                        let px = 6 + col_idx * 2;
                        let py = 8 + (row_idx as u32) * 2;
                        assert_eq!(
                            pixel(&rgba, px, py) == GLYPH_RGBA,
                            expected_white,
                            "9+ digit '9' mismatch at cell ({col_idx},{row_idx})"
                        );
                    }
                }
                for (row_idx, &bits) in PLUS_GLYPH_3X5.iter().enumerate() {
                    for col_idx in 0..3u32 {
                        let expected_white = ((bits >> (2 - col_idx)) & 1) == 1;
                        let px = 18 + col_idx * 2;
                        let py = 10 + (row_idx as u32) * 2;
                        assert_eq!(
                            pixel(&rgba, px, py) == GLYPH_RGBA,
                            expected_white,
                            "9+ symbol '+' mismatch at cell ({col_idx},{row_idx})"
                        );
                    }
                }
            }

            assert!(
                distinct_buffers.insert(rgba),
                "badge image for count={count} must be distinct"
            );
        }

        // All counts >= 10 must produce identical 9+ pixels.
        assert_eq!(
            render_taskbar_badge_rgba(10),
            render_taskbar_badge_rgba(99)
        );
        assert_eq!(
            render_taskbar_badge_rgba(10),
            render_taskbar_badge_rgba(u64::MAX)
        );

        // Optional local visual inspection preview sheet (pure stdlib PPM, never runs unless requested via env var).
        if let Ok(preview_path) = std::env::var("NANO_DUMP_TASKBAR_BADGE_PREVIEW") {
            let cols = 10u32;
            let cell = 48u32;
            let sheet_w = cols * cell;
            // Row 0: 32x32 on light taskbar bg; Row 1: 32x32 on dark taskbar bg; Row 2: 16x16 box-downsampled on dark bg.
            let sheet_h = 3 * cell;
            let mut rgb = vec![0u8; (sheet_w * sheet_h * 3) as usize];
            let row_bgs = [[243u8, 243, 243], [32, 32, 32], [32, 32, 32]];
            for row in 0..3u32 {
                for y in (row * cell)..((row + 1) * cell) {
                    for x in 0..sheet_w {
                        let off = ((y * sheet_w + x) * 3) as usize;
                        rgb[off..off + 3].copy_from_slice(&row_bgs[row as usize]);
                    }
                }
            }
            let blend = |dst: &mut [u8], dx: u32, dy: u32, src: [u8; 4]| {
                let a = src[3] as f32 / 255.0;
                let off = ((dy * sheet_w + dx) * 3) as usize;
                for c in 0..3 {
                    dst[off + c] =
                        (src[c] as f32 * a + dst[off + c] as f32 * (1.0 - a)).round() as u8;
                }
            };
            for idx in 0..cols {
                let (rgba, _, _) = render_taskbar_badge_rgba((idx + 1) as u64).unwrap();
                for row in 0..2u32 {
                    let ox = idx * cell + (cell - 32) / 2;
                    let oy = row * cell + (cell - 32) / 2;
                    for y in 0..32u32 {
                        for x in 0..32u32 {
                            blend(&mut rgb, ox + x, oy + y, pixel(&rgba, x, y));
                        }
                    }
                }
                // 2:1 box downsample to 16x16 (Windows 100% DPI).
                let ox16 = idx * cell + (cell - 16) / 2;
                let oy16 = 2 * cell + (cell - 16) / 2;
                for y in 0..16u32 {
                    for x in 0..16u32 {
                        let mut acc = [0u32; 4];
                        for dy in 0..2u32 {
                            for dx in 0..2u32 {
                                let p = pixel(&rgba, x * 2 + dx, y * 2 + dy);
                                for c in 0..4 {
                                    acc[c] += p[c] as u32;
                                }
                            }
                        }
                        blend(
                            &mut rgb,
                            ox16 + x,
                            oy16 + y,
                            [
                                (acc[0] / 4) as u8,
                                (acc[1] / 4) as u8,
                                (acc[2] / 4) as u8,
                                (acc[3] / 4) as u8,
                            ],
                        );
                    }
                }
            }
            if let Some(parent) = std::path::Path::new(&preview_path).parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            let mut out = format!("P6\n{sheet_w} {sheet_h}\n255\n").into_bytes();
            out.extend_from_slice(&rgb);
            std::fs::write(&preview_path, out).expect("save badge preview PPM");
        }
    }
}
