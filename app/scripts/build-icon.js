const fs = require('node:fs');
const path = require('node:path');

// Windows chooses a native-size frame for shortcuts, taskbar, tray and Explorer.
// Keep the approved SVG/PNG art and assemble its size exports without flattening the ICO.
function buildIcon() {
  const assets = path.join(__dirname, '..', 'assets');
  const sizes = [16, 24, 32, 48, 64, 128, 256];
  const frames = sizes.map(size => {
    const png = fs.readFileSync(path.join(assets, `icon-${size}.png`));
    if (png.toString('hex', 0, 8) !== '89504e470d0a1a0a'
      || png.readUInt32BE(16) !== size || png.readUInt32BE(20) !== size) {
      throw new Error(`Invalid ${size}px application icon`);
    }
    return png;
  });
  const header = Buffer.alloc(6 + sizes.length * 16);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(sizes.length, 4);
  let offset = header.length;
  frames.forEach((png, index) => {
    const entry = 6 + index * 16;
    header[entry] = sizes[index] % 256;
    header[entry + 1] = sizes[index] % 256;
    header.writeUInt16LE(1, entry + 4);
    header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(png.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += png.length;
  });
  fs.writeFileSync(path.join(assets, 'icon.ico'), Buffer.concat([header, ...frames]));
}

module.exports = { buildIcon };
if (require.main === module) buildIcon();
