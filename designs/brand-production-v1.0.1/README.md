# Aether Desktop ivory production icon 1.0.1

This export starts from the approved C ivory compact artwork in `designs/brand-observatory-v7/c-observatory-compact.svg`. The v7 source remains unchanged.

The production SVG keeps the same illustration and palette. The full artwork group transform increases from `scale(1.05)` to `scale(1.4)`, preserving the composition and the feather's relative size. The rounded tile and its two frame rectangles expand together from 89.8% to 95.0% of the 1024px canvas. The rim highlight follows the expanded tile. The SVG keeps a 1024×1024 canvas and transparent rounded corners.

Chromium renders the SVG at 1024px. Electron's native image resizer exports PNGs at 16, 24, 32, 48, 64, 128 and 256px; `app/scripts/build-icon.js` assembles those frames into the seven-resolution ICO.

At 1024px, the tile alpha bounds are x/y 26–998. Comparing the full render against the same SVG with the illustration group removed, using an 8-channel-value pixel-difference threshold, the artwork bounds are x=113–911 and y=126–941. That leaves 87px left and right, 100px above, and 57px below the art inside the tile. At 48px, the tile is about 45.6px and artwork bounds are about 37.4×38.2px.
