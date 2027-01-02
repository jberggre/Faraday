// Ready-made products and pictures, so a small model fills in a strong shape instead of building one.
// First drafted with Antigravity; every example in shapes.ts that uses them is print-checked by the tests.
export const PRODUCT_SOURCE = `module _inset(m) {
    if (m > 0) offset(delta = -m) children();
    else children();
}
module _down_shadow() {
    minkowski() {
        union() { children(); }
        translate([0, -100]) square([0.05, 200], center = true);
    }
}
module _top_dot() {
    difference() {
        intersection() {
            _down_shadow() children();
            square([0.1, 380], center = true);
        }
        translate([0, -0.1])
            intersection() {
                _down_shadow() children();
                square([1, 382], center = true);
            }
    }
}
function _char_w(c) =
    (c == "W" || c == "M" || c == "m" || c == "w" || c == "@") ? 1.32 :
    (c == "I" || c == "i" || c == "l" || c == "j" || c == "!" || c == "|" ||
     c == "." || c == "," || c == ":" || c == ";" || c == "'" || c == " ") ? 0.45 :
    (c == "f" || c == "r" || c == "t" || c == "1" || c == "(" || c == ")" || c == "-") ? 0.58 :
    (c >= "A" && c <= "Z") ? 1.02 :
    0.86;
function _text_units(s, i = 0) =
    i >= len(s) ? 0 : _char_w(s[i]) + _text_units(s, i + 1);
module relief(z = 3, h = 1, margin = 2) {
    z_safe = max(0, z);
    h_safe = max(0.4, h);
    z0 = max(0, z_safe - 0.4);
    m = max(0, margin);
    if ($children >= 2) {
        translate([0, 0, z0])
            linear_extrude(z_safe + h_safe - z0)
                intersection() {
                    _inset(m) children(0);
                    union() {
                        for (i = [1 : $children - 1]) children(i);
                    }
                }
    }
}
module rim(z = 3, h = 1, width = 2.4) {
    z_safe = max(0, z);
    h_safe = max(0.4, h);
    z0 = max(0, z_safe - 0.4);
    w_safe = max(1.6, width);
    translate([0, 0, z0])
        linear_extrude(z_safe + h_safe - z0)
            intersection() {
                outline(w_safe) union() { children(); }
                union() { children(); }
            }
}
module _medallion_solid(h_safe, rim_h_safe, rim_w_safe) {
    difference() {
        union() {
            body(h_safe) children();
            rim(h_safe, rim_h_safe, rim_w_safe) children();
            linear_extrude(h_safe)
                minkowski() {
                    _top_dot() children();
                    translate([0, 3.0]) circle(d = 12, $fn = 48);
                }
        }
        hole_through(h_safe + rim_h_safe)
            minkowski() {
                _top_dot() children();
                translate([0, 3.0]) circle(d = 4.2, $fn = 36);
            }
    }
}
module medallion(w = 70, h = 3, rim_h = 1, rim_w = 2.4) {
    w_safe = max(28, min(w, 174));
    h_safe = max(2, min(h, 12));
    rim_h_safe = max(0.6, min(rim_h, 4));
    rim_w_safe = max(1.6, rim_w);
    if ($children > 0) {
        _medallion_solid(h_safe, rim_h_safe, rim_w_safe)
            intersection() {
                union() { children(); }
                square([188, 174], center = true);
            }
    } else {
        _medallion_solid(h_safe, rim_h_safe, rim_w_safe)
            circle(d = w_safe, $fn = 72);
    }
}
module tealight_holder(h = 18) {
    h_safe = max(15, min(h, 60));
    cup_d = 39.5;
    cup_depth = 12;
    collar_d = cup_d + 6;
    difference() {
        linear_extrude(h_safe)
            intersection() {
                union() {
                    children();
                    circle(d = collar_d, $fn = 72);
                }
                square(188, center = true);
            }
        translate([0, 0, h_safe - cup_depth])
            linear_extrude(cup_depth + 1)
                circle(d = cup_d, $fn = 72);
    }
}
module fit_words(text, max_width = 80, max_size = 14) {
    if (len(text) > 0) {
        u = max(1, _text_units(text));
        w_cap = max(10, min(max_width, 180));
        s = min(max_size, w_cap / u);
        words(text, max(3.5, s));
    }
}
module bunny(w = 60) {
    s = w / 0.96;
    scale([s, s]) translate([0.01, -0.05]) {
        hull() {
            translate([-0.14, -0.18]) circle(d = 0.48, $fn = 56);
            translate([0.06, -0.06]) circle(d = 0.32, $fn = 48);
            translate([0.11, -0.34]) circle(d = 0.16, $fn = 36);
        }
        hull() {
            translate([0.07, -0.36]) circle(d = 0.12, $fn = 32);
            translate([0.23, -0.37]) circle(d = 0.10, $fn = 32);
        }
        translate([-0.39, -0.26]) circle(d = 0.19, $fn = 40);
        hull() {
            translate([0.11, 0.02]) circle(d = 0.22, $fn = 36);
            translate([0.20, 0.11]) circle(d = 0.22, $fn = 36);
        }
        hull() {
            translate([0.21, 0.12]) circle(d = 0.30, $fn = 48);
            translate([0.39, 0.08]) circle(d = 0.15, $fn = 36);
        }
        hull() {
            translate([0.17, 0.22]) circle(d = 0.095, $fn = 32);
            translate([0.11, 0.39]) circle(d = 0.105, $fn = 32);
            translate([0.08, 0.50]) circle(d = 0.074, $fn = 32);
        }
        hull() {
            translate([0.12, 0.20]) circle(d = 0.090, $fn = 32);
            translate([-0.01, 0.34]) circle(d = 0.100, $fn = 32);
            translate([-0.10, 0.44]) circle(d = 0.072, $fn = 32);
        }
    }
}
module goat_head(w = 60) {
  module bone(a, da, b, db) { hull() { translate(a * w) circle(d = da * w, $fn = 32); translate(b * w) circle(d = db * w, $fn = 32); } }
  difference() {
    union() {
      bone([0, 0.06], 0.42, [0, -0.22], 0.24);
      polygon([[-0.1 * w, -0.28 * w], [0.1 * w, -0.28 * w], [0, -0.5 * w]]);
      for (s = [-1, 1]) scale([s, 1]) {
        bone([0.12, 0.02], 0.14, [0.4, -0.08], 0.06);
        bone([0.1, 0.18], 0.15, [0.2, 0.37], 0.13);
        bone([0.2, 0.37], 0.13, [0.35, 0.41], 0.11);
        bone([0.35, 0.41], 0.11, [0.45, 0.3], 0.08);
        bone([0.45, 0.3], 0.08, [0.43, 0.16], 0.05);
      }
    }
    for (s = [-1, 1]) translate([s * 0.09 * w, 0.06 * w]) circle(d = 0.08 * w, $fn = 32);
  }
}
`;

export const PRODUCT_NAMES = ["relief", "rim", "medallion", "tealight_holder", "fit_words", "goat_head", "bunny"];

export const PRODUCT_GUIDE = `Finished products. Build from one of these whenever it fits: they print as one piece and nothing can hang off.
- medallion(w, h) shape; a hanging ornament with that outline (the outline sets the size; w counts only without one), a raised rim and a hanging tab. Use it for color1(). Do not add your own hole
- body(h) shape; with rim(h, 1, 2.6) shape; and relief(h, 1, 6) for a coaster, plaque or sign
- tealight_holder(h) shape; a holder for one tea light, outline at least 70 mm wide, h from 16 to 24
- tray(h, floor, wall) shape; an open trinket tray
Raised pictures and words:
- relief(z, h, margin) { outline; picture1; picture2; } draws the pictures h mm high on the surface at height z, and cuts off anything outside the outline. Put every raised picture and word inside it
- fit_words("TEXT", max_width, max_size) words shrunk until they fit that width
- goat_head(w) a goat with curled horns and a beard. bunny(w) a sitting rabbit with long ears`;
