/**
 * The YouEye symbol, the logo kit's final/symbol/youeye-symbol.svg copied unchanged. It is the default icon
 * wherever a server has no icon of its own yet (favicon, app icon). Never redraw or recolour it; if the kit changes,
 * copy the file again.
 */
export const YOUEYE_SYMBOL_SVG = "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 256 256\">\n  <title>YouEye</title>\n  <!-- Frame: a mint rounded square, 200 wide, corner radius 52. -->\n  <rect x=\"28\" y=\"28\" width=\"200\" height=\"200\" rx=\"52\" fill=\"#13B38A\"/>\n  <!-- Window: white, inset by 32 (0.16 of the frame), corner radius 24. -->\n  <rect x=\"60\" y=\"60\" width=\"136\" height=\"136\" rx=\"24\" fill=\"#FFFFFF\"/>\n  <!-- Pupil: ink, glancing up and to the right. -->\n  <circle cx=\"140\" cy=\"116\" r=\"40\" fill=\"#1B1B2F\"/>\n  <!-- Catchlight. -->\n  <circle cx=\"154\" cy=\"102\" r=\"11\" fill=\"#FFFFFF\"/>\n</svg>\n";

/** The symbol as a data URL, for <img> and ImageResponse. */
export const YOUEYE_SYMBOL_DATA_URL = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(YOUEYE_SYMBOL_SVG)}`;
